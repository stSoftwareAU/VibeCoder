# 🛡️ Hardening GitHub Actions against insider threats vs VibeCoder — gap analysis

**Status:** reference gap analysis for Issue #5665. Point-in-time: base
`f2c0444f4`, settings probed on 30 November 2026. Two ADOPT verdicts, with
follow-ups #5676 and #5677 filed.

**Comparison axis:** _a human collaborator with write access, or someone holding
that collaborator's stolen credentials_ (the threat agreed on Issue #5665), and
the GitHub Actions controls that limit what they can push, run, publish or hide.
Bot credentials are assessed too, since a stolen bot token gives the same
access.

**Sources compared.**

- **Socket** — Karlo Zanki,
  [Hardening GitHub Actions Against Insider Threats](https://socket.dev/blog/hardening-github-actions-against-insider-threats),
  chapters 10–19. The article could not be fetched from the worker's container,
  so the owner's chapter summary posted on #5665 is the source used here.
- **VibeCoder** — its own workflows under `.github/workflows/`,
  `.github/CODEOWNERS`, `infra/rulesets/main.json`,
  `infra/rulesets/release-tags.json`, the fleet-wide controls in
  `worker/deno/lib/repo_settings_harden.ts` and
  `prompts/github_actions_audit/prompt.md`, [`SECURITY.md`](../../SECURITY.md)
  and [`docs/THREAT-MODEL.md`](../THREAT-MODEL.md). Line numbers are at base
  `f2c0444f4`.

**Scope.** VibeCoder's own workflows plus the fleet-wide controls. This document
changes no code, workflow or setting.

**Verdicts.** Each chapter gets exactly one:

- **ADOPT**: a gap the worker can close, with one follow-up issue.
- **SKIP**: does not apply to this repository.
- **ALREADY-COVERED**: an existing control meets it.
- **OWNER STEP**: an organisation or account setting the worker can neither read
  nor change; listed in the [owner checklist](#owner-checklist).

**Rollout rule for every ADOPT (agreed on #5665).** Repository-file changes
(workflows, `infra/rulesets/*.json`, CODEOWNERS) take effect in the same PR,
provided the required `gate` check stays green. Repository or org setting
changes (through `repo_settings_harden.ts` or `github_actions_audit`) are
reported only at first, and enforced in a later issue.

## Where the controls sit

```mermaid
flowchart LR
    I["Insider or stolen<br/>credential"] --> A["Account<br/>ch. 10–11<br/>OWNER STEP"]
    A --> W["Workflow edit<br/>ch. 12 ADOPT #5676"]
    A --> X["Workflow run<br/>ch. 13 ALREADY-COVERED"]
    X --> P["Publish / deploy<br/>ch. 14–16 SKIP"]
    X --> R["Release assets<br/>ch. 18 ADOPT #5677"]
    A --> S["Secrets in commits<br/>ch. 17 ALREADY-COVERED"]
    I -.-> D["Detection and revocation<br/>ch. 19 OWNER STEP"]
```

## Verdict summary

| Ch. | Topic                                   | Verdict         | Rests on                                                                                   |
| --- | --------------------------------------- | --------------- | ------------------------------------------------------------------------------------------ |
| 10  | Account hardening                       | OWNER STEP      | Org 2FA policy: unreadable to the worker                                                   |
| 11  | Token and privilege hygiene             | OWNER STEP      | Org PAT and OAuth policy, deploy keys: unreadable; `cargo-upgrade.yml:56`, fleet templates |
| 12  | Workflow file protection                | ADOPT (#5676)   | `infra/rulesets/main.json`, `.github/CODEOWNERS`, THREAT-MODEL R14                         |
| 13  | Workflow execution controls             | ALREADY-COVERED | No `pull_request_target`/`workflow_run`; audit prompt L116                                 |
| 14  | OIDC trusted publishing                 | SKIP            | No registry publishing; audit prompt rules 9 and 11                                        |
| 15  | npm staged publishing                   | SKIP            | No npm package published                                                                   |
| 16  | Deployment approval gates               | SKIP            | No deployment and no `environment:`                                                        |
| 17  | Push protection and secret scanning     | ALREADY-COVERED | `repo_settings_harden.ts:674`, `gitleaks.yml`, `main.json`                                 |
| 18  | Build provenance and immutable releases | ADOPT (#5677)   | `release-tag.yml`, `release_check.ts:364`                                                  |
| 19  | Detection, revocation and drills        | OWNER STEP      | Audit-log streaming is org-level; zizmor and runbook already in place                      |

## Chapters

### Chapter 10 — Account hardening — **OWNER STEP**

- **Guide:** require org-wide 2FA with WebAuthn security keys or passkeys rather
  than TOTP, shorten session lifetimes, and remember that 2FA does not protect
  PATs, SSH keys or OAuth device flows.
- **VibeCoder today:** `SECURITY.md:2361` (trusted account compromise, R4) tells
  the owner to enable 2FA on every trusted-author account. Nothing in the
  repository can set or check the organisation's 2FA method or session lifetime:
  `gh api orgs/stSoftwareAU` returns `two_factor_requirement_enabled: null` to
  the worker's token.
- **Verdict:** OWNER STEP. See the checklist.

### Chapter 11 — Token and privilege hygiene — **OWNER STEP**

- **Guide:** no standing admin rights, no long-lived classic PATs, admin
  approval and short lifetimes for fine-grained PATs, restricted third-party
  OAuth apps, GitHub Apps rather than personal automation tokens, and regular
  deploy-key and SSH-key audits.
- **VibeCoder today:**
  - The fleet bot accounts are held at write, never admin or maintain
    (`repo_settings_harden.ts:1272`, `planFleetAccountWrite`). The fleet
    reviewer already runs as a GitHub App (`pr_reviewer_app`, THREAT-MODEL R14).
    `SECURITY.md:1319` prefers fine-grained tokens over classic ones.
  - `ACTIONS_PUSH` is an org-level PAT (Issue #1636) so that dependency PRs
    trigger downstream workflows. In VibeCoder's own workflows only
    `.github/workflows/cargo-upgrade.yml:56` uses it, and every step there is
    skipped while the repository has no root `Cargo.toml`, which it has not
    today. It is live fleet-wide, though: the worker supplies the cargo-upgrade
    and deno-outdated workflow templates to fleet repositories
    (`worker/deno/lib/workflow_definitions.ts:523` and `:638`, with no
    `Cargo.toml` skip in the templates), and the high-severity
    `pr-creator-token` best-practice check tells fleet repositories to
    authenticate with this PAT
    (`worker/deno/lib/workflow_best_practices.ts:131-142`, suggested fix at
    `:187`). Any fleet repository with a Rust or Deno root therefore uses it
    today. The secret exists at organisation level, so a stolen `ACTIONS_PUSH`
    reaches every repository that secret is shared with, not only VibeCoder.
  - The VibeCoderST and stservice worker tokens are provisioned on each host.
    Their type and expiry are not recorded anywhere the worker can read.
  - The org's PAT policy, OAuth-app restrictions and this repository's deploy
    keys cannot be read: `gh api repos/stSoftwareAU/VibeCoder/keys` returns 404
    to the worker's token.
- **Verdict:** OWNER STEP. Every gap here is an org policy or a credential only
  the owner holds. Replacing `ACTIONS_PUSH` also needs a worker change: the
  templates and the best-practice check above keep recommending it until the
  owner supplies an App credential, and the worker is then changed to match. See
  the checklist.

### Chapter 12 — Workflow file protection — **ADOPT** → #5676

- **Guide:** block unreviewed changes to `.github/workflows/**` with push
  rulesets, keep bypass lists empty, restrict branch deletion, and stop Actions
  creating or approving pull requests.
- **VibeCoder today:**
  - Already in place: `infra/rulesets/main.json` has an empty `bypass_actors`
    list and blocks deletion and force-push on the default branch.
    `infra/rulesets/release-tags.json` blocks deleting or moving release tags.
    `repo_settings_harden.ts:9-10` sets
    `can_approve_pull_request_reviews: false` and a read-only default
    `GITHUB_TOKEN`.
  - Gap (before #5676): `.github/CODEOWNERS` routes `/.github/` and
    `/infra/rulesets/` to @nleck and @Green-Beret, but only as advice.
    `main.json` set `require_code_owner_review: false`, so a PR that edited a
    workflow merged on the fleet reviewer App's approval with no human code
    owner (THREAT-MODEL R14, Issue #2606). `repo_settings_harden.ts` turned
    code-owner review off in every repository ruleset and never back on.
  - A push ruleset that blocks every push to `.github/workflows/**` would also
    block the worker's own PRs that edit workflows. The owner chose required
    code-owner review instead (#5665, Round 2).
- **Verdict:** ADOPT. #5676 requires code-owner review on VibeCoder's default
  branch, so a PR touching `/.github/` waits for @nleck or @Green-Beret. It also
  changes everything that holds the advisory-only policy: the harden step above,
  the CODEOWNERS header, `worker/deno/tests/codeowners_test.ts`,
  `worker/deno/tests/code_owner_review_off_policy_test.ts`, THREAT-MODEL R14 and
  `prompts/best_practices/buckets/general.md`. Without those changes,
  `repo-settings-harden` would turn the setting straight back off. Agent PRs
  that edit workflows will wait for a human approval; the owner accepted that
  cost.
- **Status:** delivered by #5676 — `infra/rulesets/main.json` requires
  code-owner review, and `repo-settings-harden` no longer turns it off on
  VibeCoder; the live ruleset follows once an admin applies `main.json`.

### Chapter 13 — Workflow execution controls — **ALREADY-COVERED**

- **Guide:** separate who can contribute code from who can run CI. Limit
  `workflow_dispatch` on deployment workflows to a release team, and decide how
  `pull_request_target` is used before GitHub blocks it by default on 2
  December 2026.
- **VibeCoder today:** no workflow under `.github/workflows/` uses
  `pull_request_target`, `workflow_run`, `environment:` or `id-token`. Seven
  workflows accept `workflow_dispatch` (`aws-emulator`, `cargo-upgrade`,
  `container-build`, `dependency-audit`, `gitleaks`, `security-tabletop`,
  `security-tree-sweep`). None deploys. Starting one already needs write access,
  and the only one with a custom secret, `cargo-upgrade`, skips all its steps
  (chapter 11; fleet copies of that workflow do not). For fleet repositories,
  the Actions audit flags `pull_request_target`, `workflow_run` and comment
  triggers that run untrusted code
  (`prompts/github_actions_audit/prompt.md:116`).
- **Verdict:** ALREADY-COVERED. Nothing here deploys, so a release-team
  restriction would protect nothing, and the December default block changes
  nothing because no workflow uses the trigger.

### Chapter 14 — OIDC trusted publishing — **SKIP**

- **Guide:** replace `NPM_TOKEN`, `PYPI_API_TOKEN` and cloud secrets with OIDC
  trusted publishing, confining `id-token: write` to a publish job that runs no
  build scripts.
- **VibeCoder today:** publishes no package to any registry and holds no
  registry or cloud secret. `container-build.yml` builds and tests images but
  pushes none. For fleet repositories, the Actions audit already flags
  `id-token: write` on jobs that do not publish (rule 9,
  `prompts/github_actions_audit/prompt.md:363`) and long-lived publish tokens
  where OIDC trusted publishing is available (rule 11, `:382`).
- **Verdict:** SKIP. Nothing to adopt here, and the fleet side is already
  covered by the audit.

### Chapter 15 — npm staged publishing — **SKIP**

- **Guide:** publish with npm's "Stage only" setting, so a human maintainer
  approves each release through a 2FA challenge an OIDC token cannot pass.
- **VibeCoder today:** publishes no npm package. Staged publishing is a setting
  on the npm package, outside any GitHub repository. Whether a fleet repository
  publishes to npm is visible only to the Actions audit, which already flags a
  long-lived `NPM_TOKEN` (rule 11).
- **Verdict:** SKIP.

### Chapter 16 — Deployment approval gates — **SKIP**

- **Guide:** keep production secrets in GitHub Environments with required
  reviewers, self-review blocked, admin bypass off, branch and tag restrictions,
  and wait timers.
- **VibeCoder today:** no workflow deploys and none uses `environment:`. The
  only custom secret in this repository is `ACTIONS_PUSH` (chapter 11), which is
  not a deployment secret.
- **Verdict:** SKIP.

### Chapter 17 — Push protection and secret scanning — **ALREADY-COVERED**

- **Guide:** turn on secret scanning and push protection with delegated bypass
  approval, scan Git history and built artefacts, and rotate exposed secrets
  rather than only deleting them from HEAD.
- **VibeCoder today:** the repository is public. `repo_settings_harden.ts:674`
  enables `secret_scanning` and `secret_scanning_push_protection` on public
  fleet repositories (private ones need the paid add-on, Issue #2225).
  `infra/rulesets/main.json` requires secret-scanning alerts to be resolved
  before a merge (`require_secret_scanning_alert_resolution`).
  `.github/workflows/gitleaks.yml` scans each PR's commit range (`:94`), and
  runs an audited full-history sweep over every ref (`:116`, Issue #4190) that
  fails while a confirmed leak is unrotated. The only release artefact is
  `tool-versions.json`, which the worker generates.
- **Not verified:** whether push protection is on for this repository right now
  (`security_and_analysis` reads `null` to the worker's token), and whether
  delegated bypass is set up. See
  [settings this analysis could not verify](#settings-this-analysis-could-not-verify).
- **Verdict:** ALREADY-COVERED, from the harden code path and the CI scans.

### Chapter 18 — Build provenance and immutable releases — **ADOPT** → #5677

- **Guide:** generate SLSA build provenance with
  `actions/attest-build-provenance`, verify it downstream with
  `gh attestation verify`, and turn on immutable releases so published assets
  and tags cannot change.
- **VibeCoder today:** `.github/workflows/release-tag.yml` publishes each
  release with a `tool-versions.json` asset (`contents: write`, `:44`) and no
  provenance. A frozen host downloads that asset
  (`worker/deno/lib/release_check.ts:364`) and trusts it as it is.
  `release-tags.json` keeps tags fixed, but an asset can still be replaced, and
  the workflow itself uploads with `--clobber` (`release-tag.yml:146`). The
  immutable-releases setting returns 404 to the worker's token.
- **Verdict:** ADOPT. #5677 attests the asset in `release-tag.yml` (a repository
  file, so it takes effect in the same PR) and checks the attestation in
  `release_check.ts`, warning when it is missing or fails. It reports the
  immutable-releases setting without changing it (report-only first), and
  records that the `--clobber` path must be resolved before that setting can be
  turned on.

### Chapter 19 — Detection, revocation and drills — **OWNER STEP**

- **Guide:** stream the organisation audit log off GitHub and alert on
  high-signal events (branch-protection overrides, deleted workflow runs,
  repositories made public). Prevent configuration drift with linters such as
  zizmor, and rehearse an account-revocation runbook.
- **VibeCoder today:** zizmor runs on every PR
  (`.github/workflows/validate-scripts.yml:280`, Issue #4399), along with
  actionlint and the weekly `github_actions_audit` scan. `SECURITY.md:2369` has
  an agent-incident runbook whose step 3 (`:2447`) revokes and replaces exposed
  PATs, App tokens and App private keys. Audit-log streaming is an organisation
  setting the worker cannot configure.
- **Verdict:** OWNER STEP. Streaming and drills are organisation-level work; the
  drift controls are already in place.

## Owner checklist

One line per OWNER STEP item. Apply these after this document merges.

- [ ] **Ch. 10 — 2FA required:** Organisation settings → Authentication security
      → turn on "Require two-factor authentication".
- [ ] **Ch. 10 — phishing-resistant 2FA:** ask every member with write access,
      and the bot accounts, to register a passkey or security key (Account
      settings → Password and authentication), and remove SMS as a method.
- [ ] **Ch. 10 — session lifetime:** if the organisation uses SAML SSO, shorten
      the session lifetime in the identity provider.
- [ ] **Ch. 11 — classic PATs:** Organisation settings → Personal access tokens
      → Settings → block classic tokens from accessing organisation resources.
- [ ] **Ch. 11 — fine-grained PATs:** same page → require administrator approval
      and set a maximum lifetime.
- [ ] **Ch. 11 — `ACTIONS_PUSH`:** Organisation settings → Secrets and variables
      → Actions → replace this PAT with a short-lived GitHub App token. Do not
      delete it first: the fleet cargo-upgrade and deno-outdated workflows
      (`workflow_definitions.ts:523`, `:638`) and the `pr-creator-token` check
      (`workflow_best_practices.ts:131`) depend on it, and without it their PRs
      fall back to `GITHUB_TOKEN` and get no CI. Once the App credential exists,
      the worker templates and check are changed to use it, and only then is the
      PAT deleted.
- [ ] **Ch. 11 — worker tokens:** confirm the VibeCoderST and stservice tokens
      on each host are fine-grained with an expiry, and rotate any classic
      token.
- [ ] **Ch. 11 — OAuth apps:** Organisation settings → Third-party access →
      OAuth application policy → restrict access and review approved apps.
- [ ] **Ch. 11 — deploy and SSH keys:** each repository → Settings → Deploy
      keys, and Organisation → People → each member's SSH keys: remove any key
      no current person or system owns.
- [ ] **Ch. 19 — audit-log streaming:** Enterprise settings → Audit log → Log
      streaming (Enterprise Cloud) → stream to a store you control, and alert on
      ruleset bypasses, deleted workflow runs and repositories made public.
- [ ] **Ch. 19 — revocation drill:** rehearse step 3 of the
      [agent-incident runbook](../../SECURITY.md#agent-incident-runbook) for a
      stolen human account as well as a worker credential, and record the date.

## Settings this analysis could not verify

The worker's token returned these as `null` or 404 on 30 November 2026, so none
of the verdicts above relies on their live value:

- Organisation 2FA requirement (`two_factor_requirement_enabled: null`).
- This repository's live secret scanning and push protection state
  (`security_and_analysis: null`). Chapter 17 relies on the harden code path
  instead.
- Push-protection delegated bypass, which nothing in the repository configures.
- Immutable releases (`repos/stSoftwareAU/VibeCoder/immutable-releases` returns
  404). #5677 reports it.
- Deploy keys (`repos/stSoftwareAU/VibeCoder/keys` returns 404).
- The org's PAT policy, OAuth-app restrictions and audit-log streaming.
