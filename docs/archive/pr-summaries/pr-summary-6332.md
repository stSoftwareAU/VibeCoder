## Summary

Refs #6332. This covers five credential-bearing jobs (release tag, App-token proposal, scheduled APT pin tracking, and two dependency-audit trackers). Fleet-provisioned workflow templates in `worker/deno/lib/workflow_definitions.ts` (PAT and App-token variants; Cargo, Deno and npm tracking) require a coordinated guard-provisioning rollout so templates do not reference a nonexistent file on target repositories. Keep #6332 open for that rollout.

## Spec

- Detect the actual Ubuntu release and compare installed affected source-group binary package versions with dpkg's version ordering, using the security notice's release-specific fixed revision. The 24.04 Python 3.12 notice is not applied to 26.04.
- If and only if an installed package is stale, perform a signed APT metadata update and upgrade those packages (and necessary dependencies), with no package removals or full upgrades. Re-read dpkg and fail the affected job on error or an unresolved stale package. Bound the step to four minutes.
- Keep all existing action pins, job permissions, OIDC roles and production rules. Tests and guard use no new external actions. Where relevant, existing notification steps do not use credentials after guard failure.
- In-job package checks cannot prove an already-running runner or D-Bus daemon is patched, or protect the initial checkout / job-level token. Prefer patched runner images and do not treat package-floor evidence as a host attestation. No Debian container floor changes.
- References: [OpenSSL](https://ubuntu.com/security/notices/USN-9466-1), [curl](https://ubuntu.com/security/notices/USN-9886-1), [Python](https://ubuntu.com/security/notices/USN-9293-1), [glibc](https://ubuntu.com/security/notices/USN-9730-1), [D-Bus](https://ubuntu.com/security/notices/USN-9728-1).

## Evidence

- Local synthetic package inventory regression script passed with real dpkg version ordering. Cases include exact floors, later revisions, optional packages absent, stale packages targeted and rechecked, unresolved upgrade, APT and query failure, wrong OS/release and empty inventory. No network or package installs were performed by the tests.
- All 22 changed workflow YAML files parsed with PyYAML; 29 guard placements and three test placements verified immediately after the existing checkout; unchanged actions and job permissions verified structurally across all three repositories.
- Full project CI, actionlint, ShellCheck, live runner package inventory and hosted image integration have not been verified locally. Existing PR checks must pass before merge.

## Test Plan

- Run `bash .github/scripts/test-ubuntu-security-floors.sh` (passed locally).
- Existing CI now runs that deterministic regression script; verify the normal required checks and review the ordered steps before merge.
