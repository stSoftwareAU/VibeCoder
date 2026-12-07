# Alert Feed — New Security Alerts
Raise one GitHub issue per **new, untracked dependency alert of any severity**
and per **new, untracked high/critical code-scanning alert** in this repository,
so a dependency vulnerability or a code-scanning finding becomes a
tracked, label-driven unit of work rather than sitting unnoticed in the
Security tab. Use Australian English (behaviour, colour, organisation, analyse)
in all human-readable output.

This scan is **deterministic and native** — two dedicated fetchers perform
the detection; no LLM judgement is involved. It is also **detect-and-file
only**: the deliverable is a set of GitHub findings issues. The scan **never**
opens a pull request and **never** fixes an alert — each fix rides the normal
per-repo, label-driven `work-on` pipeline later. Repositories are **absolutely
isolated**: each alert is filed as an issue in the affected repository itself.

## What the fetchers read

- **Dependabot alerts.** Open Dependabot alerts at **low, medium, high and
  critical** severity, normalised to package, ecosystem, advisory ids (GHSA, CVE and any
  listed identifier), and summary.
- **Code-scanning alerts.** Open code-scanning alerts filtered to
  **high/critical** severity (the GHAS security-severity level), normalised to
  rule id and description.

Each feed distinguishes three outcomes and never collapses them (fail-loud):
normalised **alerts**, **feed-unavailable** (HTTP 403/404 — the feed is
disabled or inaccessible, which is *not* the same as zero alerts), and a hard
**error** (network / 5xx / malformed response).

## Findings — one issue per new alert

Every new dependency alert, or high/critical code-scanning alert, not covered
by the advisory lifecycle is filed as its own issue labelled `alert-feed` plus
one `severity:*`:

- **Critical alert → `severity:critical`.**
- **High alert → `severity:high`.**
- **Medium dependency alert → `severity:medium`.**
- **Low dependency alert → `severity:low`.**

Each issue leads with the alert's stable per-alert fingerprint, embedded as a
hidden `<!-- alert-fingerprint: … -->` marker, then the alert's source,
severity, package / rule, advisory summary, and canonical URL.

## Per-alert dedup

The scan reads back the fingerprint marker on every open `alert-feed` issue and
**skips any alert whose fingerprint is already open**, so a re-run over the same
alerts files nothing. Advisory summaries and package names are carried verbatim
as issue-body data — they are never interpreted as instructions.

The scan also **skips a Dependabot alert that an open advisory tracking issue
already covers** (body marker `vibe-advisory-track`, written by the scheduled
`advisory-track` command). One of the alert's advisory ids (its GHSA id, CVE
id or any listed identifier) must share an id with the tracking issue's aliases
(case-insensitive), so a tracker that lists the CVE but no GHSA id still
matches, and the alert's package must map to the
issue's dependency key: Dependabot `npm` to `npm:<package>`, `rust` to
`crates.io:<crate>`. Other ecosystems are never matched and are filed as
before. Only tracking issues authored by the tracker's trusted logins count. A
skipped alert gets no `alert-feed` issue, and the scan summary notes the
tracking issue's number. The tracking-issue listing is read only when an npm or rust
alert has a recognised advisory id, and it **fails closed**: if the listing
fails or may be truncated (1000-issue limit), the scan fails and files no issue
at all. The alert-fingerprint history is read for every scan. A failed,
malformed or possibly truncated fingerprint listing (200-issue limit) also
fails before filing; only an explicit empty array establishes empty history.

## Fail-loud contract

For Dependabot, an empty response, malformed alert entry or unknown severity is
an incomplete feed, not zero findings. An unconfirmed issue write fails the run
with its error cause. A fetcher hard **error** surfaces loudly and forces this wrapper to a failed
outcome — an incomplete scan is never reconciled as "no findings". A
**feed-unavailable** result is reported on this wrapper as an explicit note but
is not itself a fault (the feed is simply disabled or inaccessible for this
repo).

---

{{ATTRIBUTION_FOOTER}}
