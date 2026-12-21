# Container and CI refresh — Issue #6017

This record covers the remaining refresh from `main@cbb4bcd24fc2` on
21 December 2026. Release selections require an authoritative publication
time, compatibility and integrity evidence; an unreachable source remains
unknown. Routine external releases must clear the configured 24-hour floor.

## Revalidation

Classification: **partially superseded**.

- #6027 (`6c3cf2fc573f`) supplies Node 24.24.0 and signed distribution hashes.
  #6029 (`8632765fbabc`) adds advisory-aware age enforcement and ARM64 CI.
- #6035 (`f08bce801606`, #6015) asserts the installed Node runtime before use.
  These security controls are retained.
- #5988 (`f91221e0b187`) changes credential staging and integration timeout;
  neither authorises weakening provider isolation.
- #6030 (`0d09659f607e`) refreshes nine components and reconciles shared Action
  pins. #6031 (`a7408b6904a9`) installs manifest-pinned PowerShell in CI.
- #6026 and #6034 are closed, unmerged attempts; they are evidence to inspect,
  not delivered scope. Their old release selections need fresh verification.
- The incomplete path checks were resolved to
  `.github/workflows/{cargo-audit,cargo-upgrade,security-tree-sweep,semgrep}.yml`
  and `.node-version`. The GitHub commit API since issue creation reports only
  #6030 for cargo-upgrade/security-tree-sweep and #6027 for `.node-version`;
  cargo-audit and semgrep have no intervening changes. No root `Cargo.lock`
  or `INTENT.md` exists at this head; the INTENT path's API history is empty.
- #6046 is open and exclusively owns Playwright, MCP, Chromium and FFmpeg.
  Final browser parity and release evidence wait for that delivery.

## Acceptance scope

- Delivered on main: the security changes and earlier increments above.
- Outstanding here: remaining release audit, coupled tool and CI pins,
  effective-version checks, provider compatibility and build evidence.
- Blocked on #6046: browser implementation and final browser parity.
- External: publication through the standard release process and subsequent
  live fleet rollout verification. A successful build is not a deployment.

## Inventory and release evidence

Upstream verification is in progress; no unverified component is claimed current.
