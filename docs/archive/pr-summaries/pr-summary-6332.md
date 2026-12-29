## Summary

Provision the existing Ubuntu advisory guard with credentialed fleet templates,
and audit existing repositories for stale assets, misplaced guards and failure
handlers that could bypass them. Preserve the hosted integrations from PR #6333.

Part of #6332

## Spec

### Intent and Rationale

- Workflow sync must distribute the script before a dependent workflow can use
  it. Requests bundle both files, with an asset-first prerequisite for separate
  PRs, and distinguish this security rollout from older capability requests.
- Reuse `.github/scripts/ensure-ubuntu-security-floors.sh` as the package-policy
  owner. Its blob remains `268df7e9d82de79ccc0ac90f70a6749094fda198`.

### Essential Design Decisions

- Cover PAT updates, both App variants and their preparation jobs, Cargo/Deno/npm
  advisory trackers, and Cargo/Deno quality jobs that carry Codecov secrets.
  Built-in read-only tokens alone do not select unrelated jobs; Debian job
  containers remain outside this Ubuntu host guard.
- Optional Cargo jobs may condition the guard on `hashFiles('Cargo.toml') != ''`
  only when every later step retains that condition. Status overrides also need
  a successful guard or normal job success as a top-level AND term.
- Standalone reviewer entry points load the catalogue without the worker import
  map; the YAML parser uses the repository's existing explicit JSR import form.
- The existing sync writes requests, not target files. Preserve action pins,
  permissions, App environments, triggers and existing gates. No live credential
  or external configuration change is part of this implementation.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@ca013238fe13 — since
  2026-12-29T19:57:18Z (issue opened) — 0 overlapping, 0 cited by an owner,
  0 delivered by this issue. Classification: **actionable**. API history checks
  for the template and sync files also returned no intervening main commits.
- The owner explicitly keeps #6332 open for fleet rollout. PR #6333 remains open;
  this branch incorporates its `3dda022e1d9f1756c7079edf75f69e2b10339fec` head,
  including its manifest-gating CI repair, without treating it as merged.
- Read-only downstream audits found AutoTrader's guard file absent. BackTesting
  already has the exact canonical script and guarded Cargo update/quality jobs;
  its advisory workflow still lacks the catalogue's tracking capability.

## Evidence

- Security regression:
  `worker/deno/tests/ubuntu_security_rollout_test.ts::Ubuntu rollout - credentialed templates guard immediately after checkout`
  failed on the unchanged base template code (`undefined` guard id), then passed
  with this change. The template/auditor/sync files at that red run were identical
  to `origin/main`; the inherited PR changed only hosted files and scripts.
- **Original trigger closed:** generated credentialed paths put the guard before
  tooling, patch application and token creation. A missing script fails the step;
  stale assets trigger an upgrade request. Conditional/ignored guards and OR or
  quoted-AND notification bypasses are refused, with the mirrored manifest
  exception retaining every later step's gate. No trivial bypass remains in
  these checked forms.
- The requested release mappings were checked against Ubuntu's notices:
  [OpenSSL](https://ubuntu.com/security/notices/USN-9466-1),
  [curl](https://ubuntu.com/security/notices/USN-9886-1),
  [Python 3.12](https://ubuntu.com/security/notices/USN-9293-1),
  [glibc](https://ubuntu.com/security/notices/USN-9730-1) and
  [D-Bus](https://ubuntu.com/security/notices/USN-9728-1). Python applies only to
  Noble. Package inventory is not evidence of process/image refresh.
- The condition validator follows GitHub's documented
  [status-check semantics](https://docs.github.com/en/actions/reference/workflows-and-actions/expressions#status-check-functions)
  and [default-setting precedence](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#defaultsrun).
- Backend/workflow change: no visual surface. Static asset paths, structured YAML
  inspection, author-verified dedup and an anchored canonical rollout marker keep
  the new path within existing trust boundaries. No new dependency or permission
  is introduced by this implementation.

```mermaid
flowchart LR
    A[Audit existing repository] --> B[Request with script and workflow]
    B --> C[Same commit, or script first]
    C --> D[Checkout and guard]
    D -->|passes| E[Tooling, patch and credentials]
    D -->|fails| F[Stop affected job]
```

## Acceptance Criteria

- **missing** — Coordinate AutoTrader and BackTesting downstream without making
  implementation completion depend on live credentials. — reason: external:
  deploy this catalogue, execute the configured fleet setup's workflow-sync pass,
  and land the required target-repository PRs. The ready command, rollout ordering
  and separate hosted/process evidence requirements are in
  `docs/EXTENDING.md#ubuntu-advisory-guard-rollout`; read-only audits were run here.

## Test Plan

- Added `worker/deno/tests/ubuntu_security_rollout_test.ts`: real template/body
  generation and sync orchestration cover new repositories, missing/stale assets,
  existing unsafe workflows, API failure, local-file/API fallback, prior-request
  suppression and repeated synchronisation. The named security regression was
  observed red on base and green after the fix.
- Added `worker/deno/tests/ubuntu_security_workflow_test.ts`: positive and negative
  checks for the eleven guarded template forms, five inherited hosted jobs,
  ordering, status overrides, manifest mirroring, credentials/default inheritance,
  malformed input, excluded platforms and hostile text.
- Extended `.github/scripts/test-ubuntu-security-floors.sh` while retaining its
  existing cases: install/recheck-query/comparison failures, source-group siblings,
  multiarch packages, backports, epochs and binary rebuild revisions. This pins
  the inherited implementation rather than changing its package policy.
- Existing tests retain their behaviour assertions:
  `worker/deno/tests/app_token_workflows_5861_test.ts` now permits the required
  guard before the patch while preserving the no-dependency-code boundary;
  `worker/deno/tests/setup_workflow_sync_test.ts` uses real generated bodies to
  satisfy the new rollout-marker prerequisite;
  `worker/deno/tests/workflow_auditor_test.ts` supplies the canonical asset and
  splits valid YAML jobs instead of corrupting block scalars. Cross-file capability
  aggregation and existing refusal/idempotency checks remain asserted.
  `worker/deno/tests/purge_stale_workflow_issues_test.ts` now provides the asset
  before expecting closure and keeps a request open when the asset is absent.
- Targeted workflow, template, audit, sync, purge and standalone reviewer checks
  passed. Final `./quality.sh < /dev/null`: **PASSED (with skipped checks)**.
  Both parallel and serial Deno unit passes, whole-tree type check/lint/format,
  completeness, workflow hygiene, Markdown, Mermaid, Semgrep and Gitleaks passed.
  Configuration integration reported no local configuration route; Checkov had
  no installed pinned scanner/image. Those two checks remain skipped, not passed.
- Shell regression, ShellCheck and individual Bash syntax checks passed. The empty
  array scan emitted one advisory warning for the inherited `stale` expansion;
  its enclosing non-empty length check makes the expansion safe.
- Corpus: 17 hosted workflow files on base and head, plus eleven managed guarded
  forms. All five protected hosted-job gaps were detected on base and absent at
  head; managed forms had zero observed false positives/negatives. The generic
  full-file helper also recommends guarding the rootless Cargo preparation job;
  production audit applicability excludes it because this repository lacks a
  root Cargo manifest. This is one applicability false positive in the raw-file
  corpus, with no observed missed in-scope gap. Markdown archives are not inputs
  to this YAML validator; its own regression fixtures were run.
- New-module ownership is registered through the existing sweep-ledger producer
  in `docs/audits/lib-sweep-coverage/top-up-6332.json`; no broad discovery campaign
  or new gate was added.

## Merge verification

Hosted CI and review remain pending. Keep #6332 open until downstream adoption is
recorded; the source and synthetic tests do not establish live runner health.

Skipped/not checked: configuration integration, local Checkov, hosted CI execution,
live package installation, runner/daemon restart verification and downstream writes. Remaining risk: installed package
floors do not prove that already-running processes use patched code.
