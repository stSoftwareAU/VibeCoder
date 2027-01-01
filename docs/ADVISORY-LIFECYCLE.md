# Advisory lifecycle contract (Issue #5717)

## Wiring

Two worker commands apply the contract. `advisory-qualify` runs from
`.github/workflows/advisory-qualification.yml`, a reusable workflow
(`on: workflow_call`) that `.github/workflows/quality.yml` calls, so it is
covered by the one required check `gate`. `advisory-track` runs from
`.github/workflows/dependency-audit.yml`, which stays path-filtered on
`pull_request` and contributes no required check.

| Command            | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `advisory-qualify` | Read-only PR gate. Takes `--base-lock`, `--candidate-lock` and `--inventory` (and optionally `--summary-file`; for a `Cargo.lock`, `--manifest` takes comma-separated `Cargo.toml` paths of the candidate checkout), scans both lockfiles (`deno.lock` or `Cargo.lock`, the same kind on both sides) through OSV and applies `qualifyMergeCandidate`, the introduced-package check and the retained-yanked check. A `deno.lock` needs `--config` (its deno.json) and refuses `--minimum-age-hours`; a `Cargo.lock` needs `--minimum-age-hours` and refuses `--config`. Exits non-zero when qualification fails. |
| `advisory-track`   | Scheduled tracker. Takes `--repo` and `--locks` (`deno.lock` or `Cargo.lock` paths, plus `--cargo-minimum-age-hours` when any is a `Cargo.lock`), scans each lockfile and files, updates, promotes or closes one tracking issue per advisory and dependency (marker `vibe-advisory-track`). A run only closes issues of the ecosystems it scanned (`npm:` for a `deno.lock`, `crates.io:` for a `Cargo.lock`). Fails closed: no writes when a scan fails.                                                                                                                                                       |

```mermaid
flowchart TD
    PR["Pull request (non-draft)<br/>quality.yml, no paths filter"] --> G["gate<br/>(the one required check)"]
    G --> Q["advisory-qualification.yml<br/>matrix: worker/deno, container/deno-seed<br/>contents: read"]
    Q --> QC["advisory-qualify<br/>base lock vs candidate lock"]
    QC -->|"unchanged exposure,<br/>fixable or not"| P["Pass as tracked risk"]
    QC -->|"new or increased, unknown,<br/>scan failed, routine new version<br/>too young, yanked or unconfirmed,<br/>yanked pin unverified, new or<br/>unrecorded exposure, or replaceable"| F["Fail the PR"]
    S["Schedule or default-branch dispatch<br/>dependency-audit.yml"] --> T["advisory-tracking<br/>contents: read, issues: write"]
    T --> TC["advisory-track<br/>both lockfiles"]
    TC -->|"scan complete"| I["Create, update, promote,<br/>close tracking issues"]
    TC -->|"scan failed"| N["No writes"]
    S --> D["deno-audit<br/>second feed, disclosure detector"]
```

`advisory-qualify --base-root <checkout> --candidate-root <checkout>` replaces
the single-lockfile flags. It qualifies every `deno.lock` of the candidate,
nested ones included, against the same path in the base.
`advisory-track --locks-root <checkout>` replaces `--locks` in the same way. Both
skip `.git` and `node_modules`, follow no symbolic links, and fail when a
directory cannot be read or no `deno.lock` exists. A lockfile the base lacks is
all new exposure, and is held to the canonical minimum age instead of the age in
the pull request's own config. A moved lockfile counts as a new one.

Behaviour of each job:

- `advisory-qualification` (in `advisory-qualification.yml`) runs on every
  non-draft pull request through `quality.yml`, whose `pull_request` trigger
  carries no `paths` filter and whose `gate` job `needs` it, so a release-bound
  PR is qualified against fresh advisory data even when no lockfile changed. The
  inventories run in parallel as a matrix, and a test compares the matrix and the
  tracker's list with every `deno.lock` committed. Each job checks out the
  candidate, which is GitHub's test merge, and that merge's own first parent
  (into `base/`), and compares the two lockfiles. The event's `base.sha` is not
  used: it can be older than the merge's base, and would then blame the pull
  request for exposure the base branch already has. A candidate that is not a
  merge commit fails. `--config` is
  read from the base checkout (`base/<inventory>/deno.json`), so a PR's own edit
  to `minimumDependencyAge` cannot decide its own qualification.
- `advisory-tracking` runs only on the schedule, or on a manual dispatch from
  the default branch.
- `deno-audit` (plain `deno audit`) is retained as a second advisory feed, but
  runs only on the schedule and on manual dispatch. It fails on unchanged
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
  RUSTSEC-only tracker does not) shares an id with the issue's aliases
  (case-insensitive), and the alert's package maps to the issue's dependency key
  through `dependabotDependencyKey` (Dependabot `npm` to `npm:<package>`, `rust`
  to `crates.io:<crate>`; other ecosystems are never matched). Only issues by
  the tracker's trusted logins (`app/github-actions`, `github-actions[bot]`)
  count, read through `listTrackedAdvisories`, the function `advisory-track`
  uses. The scan summary names the tracking issue's number. The listing is read
  only when a Dependabot alert is npm or rust with a recognised advisory id; if
  it fails or reaches its 1000-issue limit, the scan fails and files no issue.
- Qualification compares the resolved npm instance keys (including peer
  contexts), integrity and reverse-reachable dependency edges for each affected
  version, including direct specifier and workspace roots. A newly reachable
  path or changed instance is increased exposure even if the OSV query set is
  unchanged. Unresolvable graph references fail closed rather than silently
  treating the inventory as unchanged.
- JSR packages, and git and non-crates.io registry crates in a `Cargo.lock`,
  have no advisory feed. Both commands report how many there are as not covered
  by any feed, never as clean: `advisory-qualify` in its verdict and job
  summary, `advisory-track` in its result message.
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
  `--minimum-age-hours 24` arrives as a number. Both commands accept a number or
  a string for `--minimum-age-hours`, `--cargo-minimum-age-hours` and
  `--review-interval-hours`, and refuse any other type naming the flag.
- The fleet `cargo-audit`, `npm-audit` and `java-dependency-check` templates,
  and VibeCoder's own `cargo-audit.yml`, run on `ready_for_review` as well as
  GitHub's default pull request types. A draft marked ready is then audited
  afresh, unchanged lockfile included, instead of keeping its draft-time result.
  A draft is still audited, not skipped, because a skipped job reports success
  to a required check.

### Active exploitation, exposure and privacy

These apply to `advisory-track` and to the `track` jobs of the fleet
`cargo-audit` and `npm-audit` templates, which share the issue lines in
`TRACKING_LINES` (`worker/deno/lib/advisory_lifecycle.ts`).

- **Active exploitation.** OSV does not record it, so the tracker looks up each
  advisory's CVE id in CISA's Known Exploited Vulnerabilities catalogue, read
  from CISA's GitHub mirror (`cisagov/kev-data`). A listed advisory gets an
  escalation line asking for owner review, with or without a fix. The first run
  that finds an already tracked advisory listed also comments on its issue once.
  An advisory with no CVE id reads "unknown", never "not listed". A catalogue
  that cannot be read in full fails the run before any write. It is read only
  when a finding has a CVE id.
- **Exposure.** A private repository's issue lists how the package is reached:
  the dependency edges in `advisory-track`, the affected versions or installed
  locations with their lockfile in the templates, up to ten. A public
  repository's issue says that this is withheld, as it does for inventories.
- **Handling.** Every issue says whether it is an internal vulnerability record
  or a public issue whose exploit detail belongs in a private security advisory.
- **Overlapping runs.** Two runs of one tracker can both file an issue for one
  advisory. That tracker's next run closes the newer into the older.

### Owner decision still open

No remediation deadline is defined, so nothing sets or enforces one. A suitable
fix is surfaced by promoting the same issue to `actionable`. Setting deadlines,
by severity or for exploited advisories, needs the owner to decide the policy
first.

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

- The Dependabot alert feed does not feed this lifecycle: it reads every open
  alert at any of the four severities (low, medium, high, critical), and still
  files its own `alert-feed` issue for any alert the lifecycle does not track.
  Only OSV (and `deno audit` on the schedule) feed the lifecycle.
- VibeCoder itself has no `Cargo.lock`, so its own workflows list only the two
  Deno inventories. The fleet `cargo-audit` template does not run
  `advisory-qualify` or `advisory-track`, which are VibeCoder's own commands. On
  a pull request with a committed `Cargo.lock`, it scans every
  candidate `Cargo.lock`, nested ones included, and, when the base has it, the
  base's lockfile at the same path with `cargo audit --json`. A nested lockfile's
  keys carry its path. Each
  finding is keyed on advisory, crate, version and source and on each dependency
  edge (`<parent> -> <child>`) on a path that reaches the crate, directly or
  transitively, read from the `Cargo.lock` dependency entries. A package is
  identified by name, version and source (a git revision included), as
  `cargoExposure` does: crates.io's default index is printed as nothing and any
  other source in parentheses, and the repository's own crates (no `source`) are
  keyed by name alone. It fails on any key the base lacks, so a new dependent of
  an already-affected crate, a new path from a package that already reached it,
  or a dependent whose source or git revision changed, fails as increased
  exposure. It also fails on a failed or unreadable scan, and on a lockfile with
  findings whose graph it cannot read (a missing package, a repeated package, or
  a dependency naming no single package). It passes an advisory already on the
  base at the same package and dependency edges as existing exposure. It does
  not judge fix suitability or minimum age on the pull request, and that job
  stays read-only. A repository with no committed `Cargo.lock`, and a scheduled
  run, still run plain `cargo audit` in the `audit` job, which reports every
  advisory. The template's scheduled `track` job (the only one with
  `issues: write`) tracks every advisory in the lockfile when a scheduled run's
  scan succeeds, so exposure a pull request passes is tracked at that run: it
  files one issue per advisory and crate under the same `vibe-advisory-track`
  marker (`tracker="cargo-audit"`), updates it, closes a duplicate into the
  oldest issue and closes an issue whose advisory is gone, for its
  [own issues](#several-trackers-in-one-repository) only. It assesses each fix:
  a patched version `cargo audit` lists must be published and not yanked in the
  crates.io sparse index and semver-compatible with every affected resolved
  version, and then the issue is `actionable` and a promotion comment is added
  once; no listed patched version, or none that is compatible and not yanked, is
  `deferred`. An advisory-named fix is not held back by the minimum dependency
  age (Issue #5878). A missing or unreadable patched list, a range the template
  cannot read, or an index that does not answer is `unknown`, kept apart from
  `deferred`: the issue is created if absent, an existing one is left as it is,
  and the run fails. It trusts only issues by `app/github-actions`,
  `github-actions[bot]` or `github-actions`, and changes nothing when the scan
  fails or is unreadable. It names no remediation deadline. A newly disclosed
  advisory is tracked at the next scheduled run (weekly), not at the pull
  request.
- The fleet `npm-audit` template does not run `advisory-qualify` or
  `advisory-track` either. On a pull request it scans every
  candidate `package-lock.json`, nested ones included, and, when the base has it,
  the base's lockfile at the same path with
  `npm audit --json --package-lock-only --audit-level=low`. Each finding is
  keyed on its GHSA id, package, the version the lockfile records for it (its
  `packages` entry), its install location, its scope and each package that
  reaches it, directly or transitively, plus each package npm reports as exposed
  through a vulnerable dependency. The scope is `dev` when the lockfile marks
  the package `dev` or `devOptional`, and otherwise `prod`; a production package
  is keyed in both scopes, because production exposure includes development
  exposure. A dependent is a lockfile package (`(root)` for the project) whose
  dependencies, optional dependencies, peer dependencies or development
  dependencies name a package that resolves, by Node's lookup up the
  `node_modules` tree, to that install location, and so is every package that in
  turn reaches such a dependent, up to the project. The step fails on any key
  the base lacks, at any severity, so a new advisory, package version, install
  location, promotion from development to production, new path to an
  already-installed vulnerable package (a new dependent, or a new package above
  an existing one), or dependent that npm reports through a vulnerable
  dependency fails as increased exposure. Exposure that is unchanged or reduced
  (a dropped path, or a demotion to development) passes. It also fails on a
  failed or unreadable scan, including npm's error JSON on a registry failure,
  on a finding whose version the lockfile does not record, so a
  `lockfileVersion` 1 lockfile fails closed, on a finding no dependent resolves
  to, on a finding that lists no affected node or no advisory, and on a
  `package-lock.json` whose directory has no `package.json`, since npm would
  then audit the enclosing project. The pull-request `audit` job judges neither
  fix suitability nor minimum age and stays read-only. A scheduled run of that
  `audit` step is unchanged: plain `npm audit --audit-level=high`. Separately, a
  schedule-only `track` job (the only job with `issues: write`) runs
  `npm audit --json --package-lock-only --audit-level=low` on the committed
  `package-lock.json`. It fails, changing no issue, when `package-lock.json` or
  `package.json` is missing, the scan exits other than 0 or 1, or the result is
  unreadable. It files one issue per GHSA advisory and package under the same
  `vibe-advisory-track` marker (`tracker="npm-audit"`), with key `npm:<package>`
  (aliases are the GHSA id plus the advisory's CVE id, read from the GitHub
  advisory database since npm audit reports none; an existing GHSA-only issue is
  matched by key and updated in place), recording the affected resolved versions
  from the lockfile, the severity, the vulnerable range and the advisory URL.
  Any value outside an allow-list fails the run and changes no issue. Later runs
  update the same issue, close a duplicate into the oldest, and close an issue
  whose advisory is no longer reported, for its
  [own issues](#several-trackers-in-one-repository) only. The fix assessment
  starts from npm audit's `fixAvailable`, which only nominates a candidate:
  `true`, or a fix that is not semver-major, and the candidate becomes
  `actionable` (with one promotion comment) only after its suitability is
  checked. The job looks up every advisory in the GitHub advisory database (`gh
  api advisories/<GHSA id>`) for its `cve_id` (a CVE id or none) and reads the
  advisory's patched versions for the npm package (`first_patched_version`), and
  reads the package's published, non-deprecated versions from the npm registry
  (abbreviated metadata), and requires a patched version the advisory names that
  is published, not deprecated and semver-compatible with every affected
  resolved version (the Cargo job's compatibility rule). Such an advisory-named
  fix is not held back by the minimum dependency age (Issue #5878): the issue
  body and the promotion comment say the repair adopts it straight away,
  verified through `quarantine_exemption.ts`. A candidate that moves only
  another package (a parent release that no advisory names, whose age the
  workflow cannot read) is `deferred`; so is `true` for a package whose
  `effects` list in npm audit is not empty, because npm reports `true` there
  when only an installed parent can move (an `effects` list that is missing or
  not a list of strings makes it `unknown`), as is an advisory that names no
  patched version or none that is published, non-deprecated and compatible. The
  issue stays open until a fresh scan of the default branch no longer reports
  it. A semver-major-only fix or `false` (npm found no fix it can apply to the
  current tree, though a patched release may exist behind a parent's version
  range) is also `deferred`. Anything else is `unknown`: an unreadable fix
  availability, an advisory lookup (for any advisory, whatever its fix state) or
  a registry lookup that does not answer or is unreadable, or a version this
  workflow cannot read. `unknown` creates an absent issue, leaves an existing
  one as it is and fails the run. It trusts only issues by `app/github-actions`,
  `github-actions[bot]` or `github-actions`, names no remediation deadline, and
  tracks a newly disclosed advisory at the next scheduled run (weekly). The
  reconciliation (marker parsing, create, update, promote, close) is one shared
  helper, `advisoryTrackingIssues`, used by both the `cargo-audit` and
  `npm-audit` templates. For a `deferred` advisory it writes a review date into
  the marker's `recheck` field and the `- Next review:` line: midnight UTC on
  the scan day plus `DEFAULT_REVIEW_INTERVAL_HOURS` (168 hours, one week). Every
  scheduled run still rechecks the fix and promotes the issue as soon as one is
  suitable. A run on a later day that still finds the advisory `deferred` moves
  the date on and updates the issue body in place (a second run on the same day
  changes nothing); a run that finds it `unknown` leaves an existing issue, and
  its date, as they are and fails. The date is the one-interval rule of the
  owner `recheckFor` (`worker/deno/lib/advisory_lifecycle.ts`), restated in jq
  because the workflow cannot call it; the parity tests in
  `worker/deno/tests/npm_audit_track_5717_test.ts` and
  `worker/deno/tests/cargo_audit_template_5717_test.ts` keep the copies in step.
  `actionable` and `unknown` advisories carry no date and read "every scheduled
  run of this workflow". The body also has a `- Fix availability date:` line. An
  `actionable` advisory carries the day of the first scan that found a suitable
  fix: the promotion day of a `deferred` or `unknown` issue, or the scan day of
  a new issue. Later scans that still find the fix keep that day, read back from
  the existing body. A `deferred` advisory reads "none (no suitable fixed
  version is verified yet)" and an `unknown` one reads "unknown (the fix could
  not be determined)". The date is when this workflow first saw the fix, not the
  upstream release date. An issue filed before this line existed gets the day of
  its next actionable scan. The `cargo-audit` template also writes the
  advisory's CVSS vector as its severity (or "none given by the advisory" when
  `cargo audit` gives none, or a value outside the CVSS shape) and the
  advisory's source URL: its RustSec page for a `RUSTSEC-` id, otherwise its OSV
  page.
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
  version's enabled dependencies; the defaults a release's edge keeps count too,
  since another dependent may have turned a locked package's defaults off, so a
  package those defaults switch on that the lockfile lacks makes the release
  unknown. Where the lockfile's version lacks the feature, the release is
  unknown, since Cargo would have to move that package. The features a crates.io
  parent's `[features]` table asks of the pin (`dep/feature`, `dep?/feature`)
  count when that parent's own features are active: they are resolved from the
  parent's dependents in the lockfile (its requested features, its defaults, and
  its table's chains). A parent whose dependents are not recorded or whose
  requests are unreadable leaves the release unknown. A parent's table that
  never names the pin needs no such record.
- `Cargo.lock` records no features, so feature changes are not compared.
- There is no numerical remediation deadline, because the policy defines none.
- An advisory fix still inside the minimum age is not held back: every OSV
  candidate is a version the advisory names as its fix, and the quarantine
  guards routine bumps only. Such a candidate is `suitable` with
  `via: "security-fix"`, so its tracking issue is actionable at once. A
  replacement for a retained yanked crate is not an advisory fix and still waits
  out the minimum age, because the publisher controls the yank.

The modules live in `worker/deno/lib/`. All I/O is injected: the OSV scanner
receives its network access as dependencies, `crates_sparse_index.ts` receives
its network access as a `fetchImpl` parameter, `advisory_qualify.ts` receives
its file readers and writers, and `advisory_track.ts` receives a `gh` runner.
The other modules do no I/O and read no environment.

| Module                            | Responsibility                                                                |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `advisory_identity.ts`            | Advisory id normalisation, the `ecosystem:package` key, cross-feed grouping   |
| `advisory_fix_suitability.ts`     | Chooses the fix that the repository's minimum dependency age allows           |
| `advisory_lifecycle.ts`           | Tracking-issue marker, body, reconciliation and merge qualification           |
| `advisory_exploitation.ts`        | Reads CISA's exploited vulnerabilities catalogue and marks listed advisories  |
| `advisory_inventories.ts`         | Finds every `deno.lock` of a checkout and qualifies each against the base     |
| `advisory_qualify.ts`             | `advisory-qualify` command: scans base and candidate locks, reports verdict   |
| `advisory_track.ts`               | `advisory-track` command: reconciles scans with tracking issues via `gh`      |
| `dependency_audit_workflow.ts`    | Pure checks of the workflow invariants, run by `audit_config_test.ts`         |
| `deno_lock_inventory.ts`          | Reads the npm packages and uncovered JSR entries from `deno.lock`             |
| `cargo_lock_inventory.ts`         | Reads crates.io packages and uncovered git/other crates from `Cargo.lock`     |
| `osv_advisory_scan.ts`            | Scans npm and crates.io packages through OSV and fails closed                 |
| `advisory_introduced_packages.ts` | Fails new versions too young (unless a security fix), yanked or unconfirmable |
| `advisory_yanked_retention.ts`    | Retained yanked crates.io pins: identity, replacement search, tracked risk    |
| `crates_sparse_index.ts`          | Reads each crate's checksum and yanked flag from the crates.io sparse index   |
| `quarantine_exemption.ts`         | Lets a version an advisory names as its fix skip the minimum age              |

## Migration

VibeCoder itself is already migrated on the default branch: `quality.yml` calls
`advisory-qualification.yml` on every non-draft pull request into `Develop`,
`main` or `milestone/*`, and `dependency-audit.yml` runs `advisory-tracking` and
`deno-audit` on the schedule and on a manual dispatch (`advisory-tracking` from
the default branch only). Nothing further is needed there.

A fleet repository is offered the current template, but it is not changed
automatically. The `cargo-audit` and `npm-audit` specs, defined in
`worker/deno/lib/workflow_definitions.ts`, carry two detection groups, and the
workflow auditor (`worker/deno/lib/workflow_auditor.ts`) matches an existing
workflow against them. The first matches the audit command (`cargo audit`,
`cargo-audit`, `rustsec/audit-check`, or `npm audit`, `npm-audit`, `audit-ci`).
The second matches that ecosystem's own tracking-marker reader in the template's
`track` job (`vibe-advisory-track key=\"(?<key>crates\\.io:` for Cargo,
`vibe-advisory-track key=\"(?<key>npm:` for npm), so one ecosystem's template
does not satisfy the other spec. Matching is by substring, as for every spec.

A repository whose workflow matches only the audit group, such as an older audit
workflow, is classed as partial. The next time the setup command's workflow sync
(`syncWorkflowsForAllRepos` in `worker/deno/setup/workflow_sync.ts`) runs, it
raises its partial-match issue in that repository, unless a fleet-authored issue
with the same partial tag already exists, open or closed. A closed issue retired
by a trusted applicability closure does not count. It is also skipped, or
narrowed to the remaining capabilities, when an open fleet partial request
already asks for the same capability in the same file, and skipped when one open
fleet pull request changes the file. The issue lists the audit
capability as detected and the tracking capability as not detected. It carries
the current template as the suggested workflow. A workflow built from the
current template contains the marker reader and stays present. To migrate a
fleet repository:

1. Replace the repository's audit workflow with the current `cargo-audit` or
   `npm-audit` template from `worker/deno/lib/workflow_definitions.ts` (its
   `suggestedFilename` is `cargo-audit.yml` or `npm-audit.yml`). Keep the
   repository's own SAST and secret-scanning workflows; the templates replace
   only the dependency audit.
2. If the old audit job was a required check, keep the replacement's `audit` job
   required. That job is read-only (`contents: read`). Only the `track` job,
   which runs on `schedule` alone, has `issues: write`. Neither template uses
   `pull_request_target`.
3. Wait for the weekly scheduled run, which files or updates the tracking
   issues. These two templates have no `workflow_dispatch` trigger.

An open workflow-sync request for `cargo-audit` or `npm-audit` in such a
repository stays open until the current template is adopted, because the
stale-request purge (`worker/deno/lib/purge_stale_workflow_issues.ts`) closes a
request as now present only once its spec is present. The template's actions are
added to the repository's allowed-actions list
(`worker/deno/lib/workflow_sync_actions.ts`), since a partial spec's template
counts.

Existing tracking issues need no conversion. A marker with no `tracker` field is
still read, as [described below](#several-trackers-in-one-repository):

- An issue carrying the `vibe-advisory-track` marker is updated in place when
  its key matches and it shares at least one advisory alias with the scan,
  including one with an empty `recheck=""` written before the review date
  existed. An issue with the same key but no shared alias is not updated: a new
  issue is filed and the old one is closed as resolved. Only issues by
  `app/github-actions`, `github-actions[bot]` or `github-actions` are trusted;
  an issue by anyone else is ignored and a new one is filed beside it.
- An `actionable` issue filed before the `- Fix availability date:` line existed
  gets the day of its next scan as that date.
- Duplicate trusted issues of one tracker for one advisory and dependency are
  closed into the oldest.

The `java-dependency-check` template collects the dependency jars of every Maven
and Gradle build in the repository (Dependency-Check reads jars, not build
files), scans the candidate and its exact base to JSON, and fails a pull request
only on a finding, by advisory and package version, that the base lacks. A
missing or malformed report, one with an analysis exception, and one that covers
no dependency at all fail as incomplete scans. A scheduled run fails on any
finding. It files no tracking issue. The setup audit matches an older Java
workflow by its use of Dependency-Check, so it does not offer this version to a
repository that already has one.

The Deno template (`deno-audit`) runs the same `advisory-qualify` and
`advisory-track` commands as VibeCoder, from a checkout of VibeCoder pinned to
one commit (`DENO_ADVISORY_TOOL_COMMIT` in
[`workflow_definitions.ts`](../worker/deno/lib/workflow_definitions.ts)). It
qualifies every `deno.lock` of a pull request against the exact base, and its
`track` job tracks them, on the weekly schedule or on a manual run from the
default branch. It runs nothing from the audited repository, and a repository
with no `deno.lock` fails. A fix to either command reaches these repositories
only when the pinned commit is moved and the workflow is updated. The setup
audit reports a Deno repository's plain `deno audit` workflow as partial. No
migration of a fleet repository is recorded yet.

### Adopting the Deno template

1. Take the template from an up-to-date checkout of this repository's `main`.
   `setup workflow-sync` puts the YAML in the issue it files (step 2). For a
   repository where it files none, such as one with no root `deno.json` or
   `deno.jsonc`, print it from `worker/deno`:

   ```bash
   deno eval 'import { WORKFLOW_SPECS } from "./lib/workflow_definitions.ts";
   console.log(WORKFLOW_SPECS.find((s) => s.id === "deno-audit")
     .template.trimEnd());' > /tmp/deno-audit.yml
   ```

   A template taken before `DENO_ADVISORY_TOOL_COMMIT` moved to PR #6195's
   commit runs older commands, which can close the issues another audit workflow
   filed and do not list the lockfiles they scanned, so replace it with the
   current one.
2. Add the current `deno-audit` template as `.github/workflows/deno-audit.yml`
   through the repository's own pull request. `setup workflow-sync` files an
   issue asking for it, with the YAML to copy, in a configured repository with a
   root `deno.json` or `deno.jsonc` whose workflows do not match the template,
   unless a fleet-authored issue for it already exists, open or closed (an issue
   closed as not applicable does not count). For a first adoption choose a
   repository with no Deno audit workflow, so that every existing security gate
   stays as it is. An existing `npm-audit` or `cargo-audit` workflow can stay:
   each tracker leaves the others' issues alone, except for an older issue whose
   body names no writer
   ([several trackers in one repository](#several-trackers-in-one-repository)).
3. Read the `audit` job on that pull request. It runs for pull requests into
   `Develop`, `main` or `milestone/*`. It prints each `deno.lock` path it
   compared and a verdict for each. An unchanged lockfile gets `pass`, unless a
   scan fails, the base's Deno config cannot be read or an advisory's fix cannot
   be determined; each fails closed.
   Compare the paths with `git ls-files | grep -E '(^|/)deno\.lock$'` in the
   repository.
4. After the merge, run it by hand. Only `track` runs, and from any other branch
   neither job does:

   ```bash
   gh workflow run deno-audit.yml --repo <owner>/<repo>
   gh run list --repo <owner>/<repo> --workflow deno-audit.yml --limit 5
   ```

5. When that run has finished, count the open tracking issues, run the workflow
   by hand again, and count again. (A run started while another is going on the
   same branch cancels it.) The count does not change while the advisories and
   lockfiles do not, and the second run's log says `updated` or `promoted`, never
   `created`, for an issue the first run filed:

   ```bash
   gh issue list --repo <owner>/<repo> --state open --limit 1000 \
     --json author,body --jq '[.[] | select(.author.login == "app/github-actions"
       and (.body | contains("<!-- vibe-advisory-track ")))] | length'
   ```

6. Wait for the weekly run (Mondays, 06:00 UTC) and check it with
   `gh run list --repo <owner>/<repo> --workflow deno-audit.yml --event schedule`.
   The `track` log lists every lockfile it scanned; compare them with the same
   `git ls-files` list. A directory it cannot read fails the run.
7. Record the outcome on the adoption issue as counts and conclusions only: the
   event, the result, how many lockfiles were found, and how many tracking
   issues were open before and after. This repository is public, so name no
   private repository, dependency or advisory, and link no run in a private
   repository.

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
4. The newest eligible candidate wins. Eligible means compatible and, when a
   minimum applies, published at least that long ago. The result is `suitable`
   with `via: "age-eligible"`. Newest means by publication time, then by
   version.
5. A candidate whose compatibility is unknown, or whose publication date is
   unknown while a minimum applies, gives `unknown`. This check precedes rule 6,
   so an indeterminate candidate is never reported as a no-fix result.
6. Compatible candidates that are too young give `no-suitable-fix` with
   `reason: "too-young"`. The result names the soonest such candidate and sets
   `eligibleAt` to its publication time plus the minimum age. When the
   candidates are an advisory's own fixed versions (`advisoryFixes`, which the
   OSV scan sets), the soonest is instead `suitable` with `via: "security-fix"`:
   the quarantine does not hold back a CVE fix.
7. Otherwise every remaining candidate is incompatible. The result is
   `no-suitable-fix` with `reason: "incompatible"`, the newest such candidate,
   and `eligibleAt: null`.

The emergency override is not an input of `assessFixSuitability`. It is the
documented `deno.json` exclude glob (see
[the emergency dependency override](security-advisory-triage.md#emergency-dependency-override)).
That glob reaches this module as a 0-hour minimum through
`minimumAgeResolverFromConfig`, so an excluded package's too-young patch counts
as eligible under rule 4 (`via: "age-eligible"`). `advisory-qualify` reads the
config from the base checkout, and `advisory-track` reads the `deno.json` beside
each lock from the default branch.

The same rule covers a package version a pull request introduces:
`advisory_introduced_packages.ts` fails one younger than the minimum age unless
`quarantine_exemption.ts` finds that an OSV advisory names it as the fix (one
`api.osv.dev/v1/query` lookup per young package). The gate prints an
`admitted inside the <N>h minimum dependency age` line for each one. A failed
lookup grants nothing, so the quarantine holds when the advisory feed or the
registry cannot answer.

## Tracking state and marker

There is one tracking issue per tracker, advisory and dependency. The worker
finds it again by the marker on the body's first line:

```text
<!-- vibe-advisory-track key="npm:left-pad" aliases="GHSA-7p2c-4hm3-jw9x" state="deferred" first-seen="2026-12-01T00:00:00.000Z" recheck="2026-12-10T00:00:00.000Z" tracker="advisory-track" -->
```

The fields are `key`, `aliases` (comma-separated, normalised), `state`,
`first-seen`, `recheck` (empty when no review date applies) and, last, `tracker`
(see [Several trackers](#several-trackers-in-one-repository)). Values are
quote-free and at most 200 characters. `parseTrackingMarker` reads the marker
from the first line only (it also looks at the body's lines when the marker has
no `tracker`), tolerates a trailing carriage return, and returns `null` for any
malformed marker.

`stateFor` maps the suitability to a state:

- `actionable`: a suitable fix exists.
- `deferred`: no suitable fix yet (too young, incompatible or no patch).
- `unknown`: the fix status cannot be determined.

`recheckFor` sets the review date for a deferred advisory. Too-young advisories
are reviewed on their `eligibleAt` date. Others are reviewed one
`reviewIntervalHours` after the scan, which must be finite and above zero.
Actionable and unknown advisories carry no review date.

`reconcileAdvisories` decides the actions for a scan. `advisory-track` leaves out
issues known to belong to another tracker.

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
- A tracked issue that no group claims is `close-resolved`. This happens only on
  a complete default-branch scan. `advisory-track` passes in only issues of the
  ecosystems it scanned (`npm:` for a `deno.lock`, `crates.io:` for a
  `Cargo.lock`).

Escalation applies when `knownExploited` is set, or when severity is `critical`
and the state is not actionable. The body renderer decides this; reconciliation
actions carry no escalation flag.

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

### Several trackers in one repository

The `tracker` field names who owns an issue:

- `advisory-track`: the command, used by VibeCoder's own workflow and the
  `deno-audit` template.
- `npm-audit`: the `track` job of that template.
- `cargo-audit`: the `track` job of that template.

Each tracker updates and closes only its own issues, except that an issue whose
tracker cannot be told (described below) is open to any tracker that reads its
key. An advisory that two trackers both find therefore has one issue per
tracker. Each issue closes when its own tracker stops finding the advisory. The
`alert-feed` idle task still counts every tracker's issues.

Issues filed before the field existed are still read:

- With a body line starting `- Verified fixed version: `, the issue belongs to
  `advisory-track`.
- With a line starting `- Fix suitability: `, it belongs to a fleet template
  (the ecosystem in its key says which).
- With neither line (someone edited the body), any tracker that reads its key
  may still update or close it.

The next update of an issue by its own tracker writes the field, unless that
tracker still runs from an older template (below).

The two readers of the marker are `parseTrackingMarker` (TypeScript) and
`advisoryTrackingIssues` (jq in the templates). Readers older than the field
ignore a marker that has it, so they never close such an issue.

The Deno template runs `advisory-track` from the pinned
`DENO_ADVISORY_TOOL_COMMIT`, which knows the field. A `deno-audit` workflow
installed from an older template runs an older `advisory-track`, which files its
issues without the field and, depending on the template's age, may close
`npm-audit` and `cargo-audit` issues that lack the field. Such a workflow must
take the current template. The setup audit does not report it as out of date.

An already installed older `npm-audit` or `cargo-audit` template likewise closes
issues without the field that `advisory-track` filed. Issues the current
`deno-audit` template files carry the field, so only issues an older one filed
are at risk, until the current `deno-audit` template has updated them or the
repository takes the current `npm-audit` or `cargo-audit` template.

## Issue body fields

`renderTrackingIssueBody` writes the marker on line one, then these bullets in
order:

- `Advisory aliases`, `Dependency`, `Affected resolved versions`.
- `Inventories`: in a public repository this reads
  `withheld in a public repository`, and the inventories are not listed.
- `Exposure`, `Active exploitation`, `Handling`: see
  [Active exploitation, exposure and privacy](#active-exploitation-exposure-and-privacy).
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
once per distinct package name. An introduced version fails when:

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

- The lookup fails:
  `crates.io index lookup failed for crates.io:<name>@<version>: <cause>`.
- The index has no record of the version:
  `crates.io index has no record of crates.io:<name>@<version>`.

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
dependencies, `features` and the package's own `[features]` table), and a
crates.io dependent's from its sparse-index `deps` (dev-dependencies of a
published crate do not count). The release must:

- satisfy every requirement the lockfile's pinned version satisfies, so an exact
  `=1.6.0` excludes 1.6.1 and `>=1, <3` allows 2.0.0;
- offer every feature those requests name (the index's `features` and
  `features2` tables, an optional dependency counting as its own feature); a
  release without one is excluded whatever its version;
- need only dependencies that the candidate lockfile already meets: its non-dev,
  non-optional dependencies, plus the optional ones the requested and default
  features switch on, and each feature it asks of such a locked dependency must
  exist in a locked version meeting its requirement.

A dependent with no manifest, no readable requirement or feature list, a git or
other-registry source, or a failed index lookup, or a release whose index entry
lacks the dependency list or feature table it needs, or whose dependency the
lockfile does not meet, leaves the release unknown, which fails with
`Cargo requirements not resolved for candidate <v>: <reason>`. A release that
the graph excludes does not stop retention from qualifying, and one that it
allows fails the gate naming it. The minimum age is the gate's configured age.
Then:

- A suitable replacement fails the gate:
  `retained yanked <label> has an eligible replacement <v> published <p>: update to it`.
- No suitable replacement passes, with the line
  `tracked registry finding (passes, not a clean scan): <label> is yanked on crates.io and retained unchanged from the base with a verified checksum and unchanged exposure — no eligible replacement: <reason>, candidate <c> published <p>, eligible <e>, recheck <r>`.
  `<r>` comes from `recheckFor`, the rule a deferred tracking issue uses: the
  too-young candidate's eligible time, otherwise one
  `DEFAULT_REVIEW_INTERVAL_HOURS` (168 hours) after the scan. This finding is
  printed only. No tracking issue is filed for it, because `advisory-track` does
  not read it.
- An unknown result fails:
  `cannot confirm whether retained yanked <label> has an eligible replacement: <reason>`.
- A failed versions lookup fails:
  `replacement lookup failed for retained yanked <label>: <cause>`.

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

`scanPackagesWithOsv(packages, { inventory, minimumAgeHoursFor }, deps)` returns
a `QualificationScan`. `deps` holds the `fetch` for `api.osv.dev`, a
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
- Fix candidates are the distinct `fixed` versions for that npm or crates.io
  package that are semver-greater than the resolved version. A version that does
  not parse is kept as a candidate with unknown compatibility, so it surfaces as
  `unknown`. Patch status is `patched` with any candidate, `no-patch` when an
  affected entry has ranges but no candidate, and `unknown` when no affected
  entry has ranges or none names the package.
- A candidate is compatible when it is greater, not a prerelease, and in the
  same major (or the same major and minor for `0.x`). A yanked crates.io version
  is never compatible (`compatible: false`). Publication dates come from the npm
  registry `time` map or the crates.io versions API, fetched only when the patch
  status is `patched`; a failed lookup leaves every date null, which becomes
  `unknown` when a minimum age applies, with the reason
  `publication dates unavailable for <package>:
  <registry error>` so the cause
  is named in the qualification report.
- Observations merge with `mergeObservations`. A group takes the suitability of
  an `unknown` member if there is one, else of a `suitable` member, else the
  first `no-suitable-fix`. The most demanding member decides.
