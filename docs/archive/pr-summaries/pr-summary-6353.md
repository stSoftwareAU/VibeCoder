## Summary

Updated the shared Ubuntu guard for the published sudo and curl fixes, added
Jammy support, and embedded the same guard before verification-host installs.
The existing workflow-sync rollout now uses version 2 so previous requests do
not suppress the updated floors.

Closes #6353.

## Spec

### Intent and Rationale

- Reuse the source-group guard and workflow-sync catalogue; generated requests
  continue to ship the canonical script with their dependent workflows.
- Published advisory fixes use signed APT updates without a routine age delay.

### Essential Design Decisions

- Support Ubuntu 22.04, 24.04 and 26.04. Keep Resolute's curl floor unchanged;
  the curl follow-up covers Jammy and Noble. Jammy's existing-advisory mappings
  cover OpenSSL and glibc; the Python 3.12 and D-Bus notices do not apply there.
- Version the existing rollout marker so open or closed version-1 requests do
  not suppress this update. Retain fleet-author checks and repeat-run
  deduplication.
- Generate the CloudFormation block from `ubuntuSecurityGuardSource`, escaping
  shell expansions for `Fn::Sub`. Run it before prerequisite installs and clone;
  existing workflow guard placement, permissions and token boundaries remain.
- Package updates do not establish that running agents or daemons restarted. The
  Debian container retains its separate maintenance path.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@35d2c0fef30c — since
  2026-12-30T19:28:20Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue Classification: actionable. No `INTENT.md` exists. The
  subsequent main@4e3c4323e4cf cleanup change was read through the API and
  merged; its `docs/EXTENDING.md` change does not contradict these requirements.
- The security regression failed with both the base guard and base shell
  fixtures restored: `Unexpected guard success: still_stale`. It passes with the
  updated guard. No host package or credential changes were needed.
- The executor instruction prohibited delegation; no reviewer provenance is
  claimed. Fleet review remains pending.

## Evidence

- Security regression:
  `worker/deno/tests/ubuntu_security_floors_test.ts::Ubuntu security floors - USN-9928-1 and USN-9929-1 upgrade installed source groups`.
  The old Noble sudo/curl revisions cannot pass post-upgrade verification; the
  exact published floors pass without APT.
- Original trigger closed with no trivial bypass: installed binaries from the
  sudo and curl source groups, including optional and multiarch packages, use
  release-specific Debian version comparisons. Upgrade/query failures and
  remaining stale revisions fail closed before subsequent work.
- Canonical sources:
  [sudo USN-9928-1](https://ubuntu.com/security/notices/USN-9928-1),
  [curl USN-9929-1](https://ubuntu.com/security/notices/USN-9929-1),
  [Jammy OpenSSL](https://ubuntu.com/security/notices/USN-9466-1) and
  [Jammy glibc](https://ubuntu.com/security/notices/USN-9730-1).
- Backend/CLI change: deterministic inventory, rollout and rendered-bootstrap
  checks supply the evidence; no visual surface changed.

```mermaid
flowchart LR
    A[Canonical guard] --> B[Workflow-sync request version 2]
    A --> C[Generated Ubuntu bootstrap]
    C --> D[Verify and patch installed source groups]
    D --> E[Prerequisite installs]
    E --> F[Checkout and tool installers]
```

## Test Plan

- Added the named security regression above using the existing shell fixture
  helpers and real guard. Observed red with base production and base fixtures,
  then green; it asserts targeted `curl sudo` upgrades, failed re-verification
  of old revisions, and a compliant no-APT control.
- Extended `.github/scripts/test-ubuntu-security-floors.sh`: each supported
  release has below/exact/above and absent-optional cases, multiarch curl and
  sudo source grouping, OpenSSL/glibc targeting, and real dpkg tilde, epoch and
  binary-rebuild ordering. Existing query/comparison/update/install/recheck
  failures, missing glibc, Python and D-Bus cases remain. The old Jammy refusal
  became an unsupported-20.04 refusal because Jammy is now supported; curl
  fixture revisions were raised to the new floor without dropping assertions.
- `worker/deno/tests/ubuntu_security_rollout_test.ts`: old valid floors plus
  open/closed version-1 requests receive one current request; repeated syncs
  deduplicate and healthy assets need no upgrade. Current-marker look-alike
  cases retain their refusal protection. Provisioning still carries exact
  canonical contents through existing PAT/App template consumers.
- `worker/deno/tests/linux_verification_host_template_test.ts`: the rendered
  bootstrap runs the canonical guard before installs and checkout, with patched,
  stale, query-failure, upgrade-failure and still-stale outcomes. Regeneration
  preserves surrounding template text, escapes substitutions and rejects missing
  boundaries. Existing template assertions remain.
- Targeted six-file unit run passed: 92 tests, including the files above,
  `worker/deno/tests/ubuntu_security_workflow_test.ts`,
  `worker/deno/tests/host_install_scripts_test.ts` and
  `worker/deno/tests/app_token_workflows_5861_test.ts`.
- Shell fixtures, ShellCheck, targeted Deno formatting/lint/type checks and
  `deno task check:manifests` passed (976 passed, 1 ignored for manifests).
- Full `timeout 900 ./quality.sh < /dev/null` passed on the merged head: unit
  passes, lint, type check, formatting, workflow hygiene, completeness,
  Markdown/Mermaid, Semgrep and gitleaks. Configuration integration was skipped
  because no local config was available; Checkov was skipped because its runtime
  was unavailable. CI's Checkov job remains required.
- `deno task pr-summary-check` passed: no blocked or unchecked gates;
  criteria/reviewer blocks are not applicable to the issue's `## Acceptance`
  heading.
- Rule owner: `ensure_ubuntu_security_floors`; existing workflows and rendered
  template requests continue to consume its canonical script. The bootstrap now
  embeds it through `embedUbuntuSecurityGuard`; no separate floor rule was
  added.

### Deno regression avoided

- Template regeneration uses Deno TypeScript and existing imports.

## Merge verification

- CI on the pushed head and independent fleet review are pending.
- Not checked: local configuration integration, Checkov, live Ubuntu APT/AMI
  deployment or process restarts. The separate AWS-emulator integration suite
  was excluded by the targeted unit command; this change modifies bootstrap
  shell behaviour, not AWS API or IAM behaviour. No manual host evidence is a
  prerequisite for this PR.
