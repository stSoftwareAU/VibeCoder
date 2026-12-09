# 🔎 Upstream Security Advisory Triage

A short, repeatable checklist for handling "should we react to this CVE?"
questions. The goal is to assess a new advisory in minutes, not rediscover the
answer from scratch each time.

This document is a **checklist, not a policy**. For the broader threat model and
security architecture, see [SECURITY.md](../SECURITY.md). This page covers
**upstream** CVE/GHSA advisories from third parties — for the worker's own
internal MythOS-style security audits (idle trigger, finding-issue format), see
[Security Scans — Operator Manual](SECURITY-SCAN.md).

## When to use this

Use this process whenever someone posts an upstream advisory link (GHSA, CVE,
vendor bulletin) and asks whether the Vibe Coder needs to react. Example
precedent: →
 →.

## Process

```mermaid
flowchart TD
    A[New advisory URL<br/>posted as issue] --> B[Triage checklist]
    B --> C{Are we exposed?}
    C -- No --> D[Record assessment<br/>in SECURITY.md]
    C -- Yes --> E[Open audit + remediation<br/>sub-issues]
    E --> D
```

## 1. Intake

Anyone can open a GitHub issue with:

- The advisory URL (GHSA / CVE / vendor bulletin).
- A one-line question — e.g. "do we need to do anything about this?".
- The `security` label (create if missing).

No further analysis is required at intake — the goal is to capture the advisory
promptly so the worker or a human triager can pick it up.

### Automatic intake for Deno dependencies

Renovate's `deno` manager is deliberately disabled, so it never
raises a security-remediation PR for a JSR / `deno.land/x` dependency. To close
that detect→react gap, the scheduled `deno audit` job in
[`.github/workflows/dependency-audit.yml`](../.github/workflows/dependency-audit.yml)
files a single tracking issue (label `dependency-audit-failure`) when a *weekly*
run fails — i.e. a known advisory has landed against a package already pinned in
`deno.lock`. The notifier (`notify-audit-failure` command, backed by
`worker/deno/lib/audit_failure_notifier.ts`) is idempotent: one open tracking
issue per ecosystem and failure mode at a time. Treat that auto-filed issue
exactly like a human-filed intake and run the triage checklist below; the
[emergency dependency override](#emergency-dependency-override) covers the bump
itself.

The audit is **fail-closed**: it runs without
`--ignore-registry-errors`, so an advisory service that does not answer fails
the job instead of exiting 0 having checked nothing. Two tracking issues are
therefore possible, and they need different responses:

| Tracking issue title | What happened | What to do |
| --- | --- | --- |
| `🔴 Scheduled dependency audit failed for the deno ecosystem` | The audit ran and a package pinned in `deno.lock` has a known advisory. | Triage the advisory and bump the dependency (checklist below). |
| `🔴 Scheduled dependency audit could not run for the deno ecosystem` | The advisory service did not answer — **nothing was audited**. | Confirm the service is back, re-run `dependency-audit.yml` via `workflow_dispatch`, and investigate runner egress if it persists. Do **not** restore `--ignore-registry-errors`. |

## 2. Triage checklist

For each advisory, answer all of:

- [ ] **CVE / GHSA id confirmed** — record the canonical id and CVSS.
- [ ] **Affected products listed** — copy the upstream "Affected versions" /
      "Affected products" verbatim (e.g. github.com, Enterprise Cloud,
      Enterprise Server X.Y).
- [ ] **Patched status recorded** — note the fix version and the date the
      upstream vendor patched.
- [ ] **Our exposure assessed** across each surface:
  - **Cloud only?** The Vibe Coder targets `github.com`. If the advisory only
    affects GHES, we are not exposed.
  - **Runtime dependencies** — does any package in `worker/deno/deno.json`, npm
    dependency, or system tool we shell out to (e.g. `git`, `gh`, `jq`) match
    the affected component?
  - **GitHub Actions** — does any workflow under `.github/workflows/` use the
    affected action?
  - **Code patterns** — does our code use the affected API in a way that exposes
    the vulnerability (e.g. user-controlled input flowing into a vulnerable
    parameter)?
- [ ] **Decision recorded** — exposed or not exposed, with a one-line reason.

## 3. Decision tree

- **Not exposed** — close the intake issue, add an entry to
  [SECURITY.md](../SECURITY.md) "Known upstream advisories" section recording
  the assessment.
- **Exposed** — open two sub-issues:
  1. **Audit** — confirm the exposure with code search / tests (precedent:).
  2. **Remediation** — patch, sanitise, or upgrade as needed (see
     [Emergency dependency override](#emergency-dependency-override) below:
     a fixed release inside the quarantine window is adopted at once).
     Then add an entry to [SECURITY.md](../SECURITY.md) once the audit concludes
     (precedent:).

## Emergency dependency override

The repo quarantines new dependency releases for its configured window (**24
hours** by default) before they may be
adopted — `renovate.json` `minimumReleaseAge: "24 hours"` for the ecosystems
Renovate owns (npm, GitHub Actions), `deno.json` `minimumDependencyAge`
(`age: "P1D"`) for Deno deps, and `VIBE_BUMP_QUARANTINE_HOURS` (default `24`) for
`bump-deps.sh`. This window blunts the "publish a malicious version, get
auto-merged within minutes" attack, and it is the correct default.

**Security fixes are not quarantined.** The window protects routine bumps
against supply-chain attacks; it is the wrong tool for a vulnerability fix,
where waiting only prolongs the exposure. A release that an OSV / GHSA /
RustSec advisory names as its fixed version is adopted straight away, with no
maintainer override and no evidence of active exploitation required:

- Renovate opens vulnerability-fix PRs with no wait
  (`vulnerabilityAlerts.minimumReleaseAge: null`), and Dependabot's cooldown
  never applies to its security updates.
- The worker's `bump-deps.sh` audit, its Cargo selection and the
  `advisory-qualify` gate all admit such a release inside the window
  (`worker/deno/lib/quarantine_exemption.ts`). They need positive evidence
  from OSV or crates.io; when either cannot answer, the ordinary window holds.
- The advisory tracker treats a fix inside the window as a suitable fix, so
  its tracking issue is actionable at once instead of deferred.
- Deno's native `minimumDependencyAge` knows nothing of advisories. For a Deno
  dependency, add only the affected package to the `exclude` list of the
  `deno.json` beside each affected lock (this repository has
  `worker/deno/deno.json` and `container/deno-seed/deno.json`) in the fixing
  PR, and remove it once the release is older than the window.

A yanked release is never a fix, and every other version the change moves must
still clear the window. A yank alone does not lift the window: yanking needs
the same registry credential as publishing, so a stolen token could yank the
current release and publish a new one. A young replacement for a yanked
release therefore still waits unless an advisory names it.

The override below is now only for adopting a **routine** release (one no
advisory names as its fix) inside the window, which
should be rare.

**Who may bypass.** A repo maintainer (an `allowed_authors` member). The bypass
is a deliberate, recorded exception, not a routine merge.

**When to bypass.** All of:

- The advisory is confirmed **Exposed** by the triage above (we actually use the
  affected component on a reachable path).
- The CVE is under **active exploitation** (upstream advisory, CISA KEV, or
  credible public reports), so waiting out the window carries real risk.
- Upstream has published a **fixed release** and you have read its changelog —
  the fix is a genuine patch, not an unrelated republish.
- The release is not a security fix as defined above (those need no
  override), and the risk cannot otherwise be mitigated.
- A maintainer has approved the **exact package and version**, with the evidence
  above recorded. An immature patch alone is not an emergency authorisation,
  and no agent run grants it.

**How to bypass** (pick one, lowest-friction first):

- **Merge the security PR directly.** Renovate/Dependabot already raised the
  upgrade PR; merge it immediately with a comment recording the CVE id, the
  active-exploitation evidence, and the maintainer who approved the bypass.
- **Temporary `minimumReleaseAge: "0"` rule.** Add a short-lived `packageRules`
  entry in `renovate.json` scoped to **only** the affected package, e.g.:

  ```json
  {
    "description": "EMERGENCY override — CVE-YYYY-NNNNN actively exploited; bypass 24h quarantine for this package only. Remove after upgrade. Approved by <maintainer>.",
    "matchPackageNames": ["the-affected-package"],
    "minimumReleaseAge": "0"
  }
  ```

  The blocking Semgrep check (`renovate-missing-minimum-release-age`) and the
  supply-chain gate (`renovate-release-age`) both report this rule, because it
  lifts the window for an external package. That signal is what they exist to
  give, so prefer merging the security PR directly and treat this rule as the
  recorded exception.

  For a Deno dep, add the package glob to the `deno.json` `minimumDependencyAge`
  `exclude` list beside each affected lock (this repository has
  `worker/deno/deno.json` and `container/deno-seed/deno.json`). Do not put a
  comment in `deno.json`: the advisory gate parses it as strict JSON and fails
  closed on a comment. Record the emergency rationale (CVE id, exploitation
  evidence, approving maintainer, "remove after upgrade") in the PR description
  and the SECURITY.md entry instead.

  Once that change merges, the advisory gate and tracker (see
  [advisory lifecycle](ADVISORY-LIFECYCLE.md)) see the package's minimum age as
  0, reading the `deno.json` beside each lock (the base branch's for the gate).
  The fixed release then counts as a suitable fix only when it is compatible
  with the resolved version: an incompatible fix stays `incompatible`, and one
  whose compatibility is unknown stays `unknown`. Only then is the advisory's
  tracking issue promoted to actionable rather than deferred. The PR's own edit
  to the glob does not qualify that PR, because the gate reads the base branch's
  `deno.json`. Cargo has no per-crate override in these checks.

**After the upgrade.** Record the bypass in the [SECURITY.md](../SECURITY.md)
"Known upstream advisories" entry (CVE id, active-exploitation evidence,
approving maintainer, date) and **revert** any temporary `minimumReleaseAge: "0"`
rule or `exclude` glob so the full window is restored for the next
release. The override is a fast-lane for one package on one occasion, never a
standing change.

This emergency path is purely about *expediting a legitimate fix* — it does not
weaken the quarantine for any other dependency.

**The CI-fix agent never applies this bypass to a routine release** (Issue #5751). When a dependency
audit (`deno audit`, `cargo audit`, or any check whose log reports a `GHSA-` or
`RUSTSEC-` advisory) is red on a pull request the worker maintains, the CI-fix
prompt (`prompts/ci_fix/prompt.md`, "Dependency audit failures") tells the agent
to apply the advisory-clearing change — a direct bump, a `deno.json` /
`package.json` override for a transitive npm entry, or a `Cargo.toml` `[patch]`
or parent-crate bump — at the newest release outside the repository's
configured window that clears the advisory, never a yanked one. A release the
advisory itself names as the fix is adopted even when it is inside the window,
since a security fix is not quarantined (for a Deno dependency the agent adds
that one package to the `exclude` list, as above). Every other
version the change moves in the lockfile, including the crates a parent bump
pulls in, must be outside the window too: the agent reads the diff of every
lockfile at any depth (`git diff -- '*Cargo.lock' '*deno.lock'` from the
repository root, since a bare `Cargo.lock deno.lock` pathspec misses a nested
lockfile such as `worker/deno/deno.lock`) and holds each one at its newest
release outside the window (`cargo update -p <crate> --precise <version>`)
(stSoftwareAU/VibeCoder#4437). It never passes an age below the configured one
and never edits `minimumDependencyAge` or a `minimumReleaseAge` rule, and it
adds an `exclude` glob only for the one Deno package of a security fix.

Issue 5751 had the agent make no dependency change while every fixing release
was still inside the window, waiting until one aged out. The maintainer
reversed that on 9 December 2026 (Issue #5878): the quarantine is there to protect against
supply-chain attacks, not to block CVE fixes, so the named fix is adopted at
once.

The CI-fix prompt tells the agent that a red audit is fixed in the PR even
when the base is red — the same advisory red on the base branch is never
deferred on a `Depends on` line
([Dependency audit failures](../prompts/ci_fix/prompt.md#dependency-audit-failures)).
Removing or replacing the dependency edge that pulls the vulnerable package
in also counts as a fix; an `--ignore` or allow-list entry, or an edit to the
audit workflow or audit command, never does. The agent removes the
dependency itself — replacing it with a maintained alternative, or vendoring
the part the code uses with the fix applied — only when no edge can be
upgraded, removed or replaced, and it never adds `needs-human`
(stSoftwareAU/VibeCoder#4304).

That is the prompt's instruction, not a worker guarantee. Until
stSoftwareAU/VibeCoder#3141 lands, the worker does not enforce this exception:
an audit reply that still ends in `Depends on` on a red base is deferred like
any other check, and a PR already parked on an audit `vibe-ci-fix-deferred`
marker stays parked until its tracking issue closes.

## 4. Documentation outcome

Every triage produces an entry in [SECURITY.md](../SECURITY.md), in the format
established by:

- Vulnerability id and CVSS.
- Affected products (verbatim from upstream).
- Vibe Coder exposure (one or two lines).
- Audit outcome (link to the audit PR / issue).
- Date of assessment and assessor.

This record means the next reader does not need to repeat the work, and the next
advisory has a precedent format to follow.

## Examples

| Advisory                                          | Intake                                                          | Audit                                                           | Documentation                                                   |
| ------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------- |
| CVE-2026-3854 (GitHub git push command injection) | |  | |
