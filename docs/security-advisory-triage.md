# 🔎 Upstream Security Advisory Triage

A short, repeatable checklist for handling "should we react to this CVE?"
questions. The goal is to assess a new advisory in minutes, not rediscover the
answer from scratch each time.

This page is the **triage checklist** that applies the policy. The policy itself lives in the
canonical [Release Gating and Upstream CVEs (Organisation-wide)](../CODING-STANDARDS.md#release-gating-and-upstream-cves-organisation-wide)
section of CODING-STANDARDS.md, which this page does not restate. For the broader threat model and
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
     [Emergency dependency override](#emergency-dependency-override) below if
     the fix is a dependency bump being held back by the quarantine window).
     Then add an entry to [SECURITY.md](../SECURITY.md) once the audit concludes
     (precedent:).
- **No suitable fix** — when no suitable fix exists (no patched release, only
  one too young for the repository's configured minimum dependency age, or one
  that is incompatible), record or update the advisory's one tracking issue with
  the reason, candidate version, publication time and earliest eligibility, and
  reassess. It does not block a PR solely on that advisory.

## Emergency dependency override

The repo quarantines new dependency releases for **24 hours** before they may be
adopted — `renovate.json` `minimumReleaseAge: "24 hours"` for the ecosystems
Renovate owns (npm, GitHub Actions), `deno.json` `minimumDependencyAge`
(`age: "P1D"`) for Deno deps, and `VIBE_BUMP_QUARANTINE_HOURS` (default `24`) for
`bump-deps.sh`. This window blunts the "publish a malicious version, get
auto-merged within minutes" attack, and it is the correct default.

The same window is **wrong** in one specific case: a CVE in a current dependency
is being **actively exploited** and upstream has shipped a fixed release inside
the quarantine window. Waiting 24 hours to adopt that fix prolongs the exposure.
For that case — and only that case — a maintainer may bypass the quarantine.

**Who may bypass.** A repo maintainer (an `allowed_authors` member). The bypass
is a deliberate, recorded exception, not a routine merge.

**When to bypass.** All of:

- The advisory is confirmed **Exposed** by the triage above (we actually use the
  affected component on a reachable path).
- The CVE is under **active exploitation** (upstream advisory, CISA KEV, or
  credible public reports), so the 24h delay carries real risk.
- Upstream has published a **fixed release** and you have read its changelog —
  the fix is a genuine patch, not an unrelated republish.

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
  `exclude` list with the same emergency comment instead.

**After the upgrade.** Record the bypass in the [SECURITY.md](../SECURITY.md)
"Known upstream advisories" entry (CVE id, active-exploitation evidence,
approving maintainer, date) and **revert** any temporary `minimumReleaseAge: "0"`
rule or `exclude` glob so the full 24h quarantine is restored for the next
release. The override is a fast-lane for one package on one occasion, never a
standing change.

This emergency path is purely about *expediting a legitimate fix* — it does not
weaken the quarantine for any other dependency.

**The CI-fix agent does not bypass the minimum dependency age on its own.** When a dependency audit (`deno audit`, `cargo audit`, or any check whose log reports a `GHSA-` or `RUSTSEC-` advisory) is red on a pull request the worker maintains, the CI-fix prompt (`prompts/ci_fix/prompt.md`, "Dependency audit failures") tells the agent to apply the advisory-clearing change (a direct bump, a `deno.json` / `package.json` override for a transitive npm entry, or a `Cargo.toml` `[patch]` or parent-crate bump) only when a suitable fix exists. A suitable fix is a patched release that clears the advisory, is compatible with the resolved graph, and that the repository's own configured minimum dependency age admits. A patched release too young for the repository's configured minimum dependency age is not a suitable fix. With no suitable fix the agent makes no bump. It records the advisory on its one tracking issue (the reason, the candidate version, its publication time, the earliest eligibility or recheck time, and any compatibility or mitigation notes), reassesses it later, and promotes that same issue when a suitable fix appears. The policy is canonical in [CODING-STANDARDS.md](../CODING-STANDARDS.md#release-gating-and-upstream-cves-organisation-wide).

The agent passes a zero age only in the case this page exists for: a trusted maintainer has authorised the emergency override for that advisory and that one package, as described above, and the agent names that authorising comment in its reply. It then applies the zero age to the advisory-clearing version only (`deno outdated --update --minimum-dependency-age=0 <pkg>`, or on Cargo `cargo update -p <parent> --precise <version>` after raising the parent's requirement). It does **not** touch the repository's `minimumDependencyAge` config or its `exclude` globs, so there is no temporary rule to revert afterwards. Every other version the change moves in the lockfile, including the crates a parent bump pulls in, keeps the repository's minimum dependency age. The agent reads the diff of every lockfile at any depth (`git diff -- '*Cargo.lock' '*deno.lock'` from the repository root, since a bare `Cargo.lock deno.lock` pathspec misses a nested lockfile such as `worker/deno/deno.lock`) and holds each one at its newest release outside the window (`cargo update -p <crate> --precise <version>`). When the fix needs any version still inside the window, the fixed release itself or a required version with no release outside the window, there is no suitable fix and the path above applies. The change still goes through normal review.

The CI-fix prompt tells the agent that a red audit with a suitable fix is fixed in the PR even when the base is red, and that the same advisory red on the base branch is never deferred on a `Depends on` line ([Dependency audit failures](../prompts/ci_fix/prompt.md#dependency-audit-failures)). Removing or replacing the dependency edge that pulls the vulnerable package in also counts as a fix; an `--ignore` or allow-list entry, or an edit to the audit workflow or audit command, never does. The agent removes the dependency itself, replacing it with a maintained alternative or vendoring the part the code uses with the fix applied, only when no edge can be upgraded, removed or replaced and a suitable replacement exists, and it never adds `needs-human` (stSoftwareAU/VibeCoder#4304).

The worker enforces the no-deferral rule. Since stSoftwareAU/VibeCoder#3141 landed, `_resolveBaseBranchDeferral` in `worker/deno/lib/pr_ci_processor.ts` refuses a `Depends on` deferral for a dependency-audit check and runs the ordinary charged path. A red audit with no suitable fix therefore stays red and is charged as a failed attempt until the advisory lifecycle lands in the worker (stSoftwareAU/VibeCoder#5716). A PR already parked on an audit `vibe-ci-fix-deferred` marker stays parked until its tracking issue closes.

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
