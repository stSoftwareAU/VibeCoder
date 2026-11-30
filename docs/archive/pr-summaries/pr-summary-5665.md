# PR Summary — Issue #5665

## Summary

Adds `docs/security/github-actions-insider-threat-gap-analysis.md`, a
point-in-time gap analysis of Socket's "Hardening GitHub Actions Against Insider
Threats" (chapters 10–19). It is checked against VibeCoder's own workflows, its
rulesets, and the fleet-wide controls in `repo_settings_harden.ts` and the
`github_actions_audit` prompt. Each chapter gets one verdict:

- **OWNER STEP:** 10, 11 and 19, with an owner checklist that names where in
  GitHub each item is set.
- **ADOPT:** 12 and 18, with follow-ups #5676 and #5677 filed. Each one states
  the rollout rule agreed on the issue.
- **ALREADY-COVERED:** 13 and 17.
- **SKIP:** 14, 15 and 16.

The report is also listed in `docs/security/README.md`. Closes #5665.

## Spec

### Intent and Rationale

- The issue asks for a gap analysis plus one follow-up per ADOPT, in the same
  form as `agent-containment-gap-analysis.md` and
  `security-constitution-gap-analysis.md`, rather than the changes themselves.
  That keeps the required `gate` check untouched by this PR.

### Essential Design Decisions

- Chapter 12 is ADOPT, as agreed on the issue. The analysis found that
  `repo_settings_harden.ts:707-727` turns code-owner review off in every ruleset
  and never back on. THREAT-MODEL R14, `code_owner_review_off_policy_test.ts`
  and `prompts/best_practices/buckets/general.md` hold that policy too. #5676
  therefore names every one of those places, so the harden command does not
  revert the new setting.
- Chapter 18 is one ADOPT that covers both of its parts. Provenance in
  `release-tag.yml` is a repository file and takes effect in the same PR.
  Immutable releases is a repository setting, so it is reported first, because
  the workflow's `gh release upload --clobber` path would conflict with it.
- The owner checklist lists only the OWNER STEP chapters (10, 11, 19). Settings
  the worker could not read for chapters 17 and 18 have their own "could not
  verify" section instead.
- Chapter 11's verdict is OWNER STEP even though bot credentials are assessed:
  replacing `ACTIONS_PUSH` or the worker tokens needs credentials only the owner
  holds. In VibeCoder's own workflows every step that uses `ACTIONS_PUSH` is
  skipped while the repository has no root `Cargo.toml`, but the worker's fleet
  templates (`workflow_definitions.ts:523`, `:638`) and the `pr-creator-token`
  best-practice check (`workflow_best_practices.ts:131-142`) put the PAT into
  fleet repositories. The checklist therefore says to replace it with a GitHub
  App token and change the worker templates and check before deleting it. The
  worker files themselves are unchanged in this PR.

### Undiscoverable Facts

- The article could not be fetched from the container. The owner's chapter
  summary in the issue comments is the source.
- Probed with the worker's token on 30 November 2026:
  - `orgs/stSoftwareAU` `two_factor_requirement_enabled` and
    `security_and_analysis` on this repository both read `null`.
  - `repos/stSoftwareAU/VibeCoder/keys` and `.../immutable-releases` both
    return 404.
  - `gh repo view` reports the repository as PUBLIC.

## Evidence

Documentation-only change: no code, workflow or setting changed. Every
`file:line` citation in the document was read at base `f2c0444f4` in this run.

Follow-up issues filed in this run: #5676 (Require code-owner review for
/.github/ on VibeCoder's main, insider-threat chapter 12) and #5677 (Build
provenance for release assets, and report immutable releases, insider-threat
chapter 18).

```mermaid
flowchart LR
    G["Socket guide ch. 10–19"] --> V{"Verdict"}
    V -->|"10, 11, 19"| O["OWNER STEP → checklist"]
    V -->|"12"| A1["ADOPT → #5676"]
    V -->|"18"| A2["ADOPT → #5677"]
    V -->|"13, 17"| C["ALREADY-COVERED"]
    V -->|"14, 15, 16"| S["SKIP"]
```

## Test Plan

- No test was added or changed: the diff contains only Markdown.
- `markdownlint-cli2@0.24.1` with the repository's `.markdownlint-cli2.jsonc`: 0
  issues. The first run flagged MD018 on a wrapped line starting `#5665)`, which
  was reworded.
- `deno test` on `worker/deno/tests/readme_docs_reachability_test.ts`,
  `threat_model_docs_test.ts` and `markdownlint_check_test.ts`: 36 passed, 0
  failed.

## Not done or not checked

- The org's 2FA, PAT and OAuth policies, deploy keys, live push protection,
  delegated bypass, immutable releases and audit-log streaming were not
  verified, because the token cannot read them. The document says so for each
  one.
- The guide was not read first-hand.
- Whether GitHub enforces code-owner review while
  `required_approving_review_count` is `0` is unverified. #5676 asks for it to
  be checked on a test PR.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
