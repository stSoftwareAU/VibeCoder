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

The [machine-readable audit](container-refresh-6017.json) records every manifest
entry, both architecture checksums, Codex host/code-mode-host pins, image
indexes, extra arguments, and Action resolutions. `null` publication times
mean unknown. This is a partial refresh, not an all-current certification.

| Component | Before | After | Publication (UTC) | Result / hold |
| --- | --- | --- | --- | --- |
| claude | 2.1.322 | 2.1.322 | 2026-11-10T01:58:41.811Z | unknown |
| codex | 0.167.2 | 0.179.0 | 2026-12-17T22:51:58Z | updated |
| gemini | 0.68.0 | 0.74.1 | 2026-12-17T20:56:09.845Z | updated |
| deepseek | 2.1.322 | 2.1.322 | 2026-11-10T01:58:41.811Z | unknown |
| shellcheck | 0.11.0 | 0.12.0 | 2026-12-03T04:47:02Z | updated |
| actionlint | 1.7.12 | 1.7.12 | 2026-03-30T17:49:21Z | current-release |
| cargo-deny | 0.20.2 | 0.22.3 | 2026-12-03T09:23:53Z | updated |
| gitleaks | 8.30.1 | 8.30.1 | 2026-03-21T02:17:58Z | current-release |
| pwsh | 7.6.11 | 7.7.1 | 2026-12-08T19:29:32Z | updated |
| bats-core | 1.14.0 | 1.14.0 | 2026-07-21T19:55:47Z | current-release |
| codespell | 2.4.3 | 2.4.3 | 2026-07-15T11:51:52.925076Z | current-release |
| uv | 0.13.14 | 0.14.0 | 2026-12-17T22:56:35.296922Z | updated |
| node | 24.24.0 | 24.24.0 | 2026-12-09T08:56:39Z | security-delivered |
| npm | 12.2.3 | 12.2.3 | 2026-11-18T00:32:29.486Z | current-release |
| markdownlint-cli2 | 0.24.2 | 0.25.0 | 2026-12-18T05:35:50.450Z | updated |
| cspell | 10.7.0 | 10.7.0 | 2026-12-02T07:49:20.047Z | current-release |
| graft | 0.25.0 | 0.31.0 | 2026-12-17T00:22:03.026Z | updated |
| rust | 1.99.1 | 1.99.1 | unknown | held |
| semgrep | 1.182.1 | 1.182.1 | 2026-10-22T02:11:13.063425Z | unknown |
| pyyaml | 6.0.5 | 6.0.5 | 2026-12-15T00:31:17.357270Z | current-release |
| codegraph | 1.6.7 | 1.6.7 | 2026-11-30T15:13:17Z | current-release |
| rtk | 1.4.0 | 1.4.0 | 2026-12-16T08:26:32Z | current-release |
| floci | 2.3.0 | 2.3.0 | unknown | unknown |
| tokeneconomizer | 0.1.0 | 0.1.0 | 2026-10-26T17:03:30Z | current-release |
| aws-cli | 2.40.3 | 2.40.3 | unknown | unknown |
| aws-emulator | 1.0.385 | 1.0.385 | unknown | unknown |
| gh | 2.108.0 | 2.108.0 | 2026-12-16T21:45:37Z | current-release |
| pip | 26.3.1 | 26.3.1 | 2026-12-10T06:47:33.919026Z | current-release |
| jq | 1.8.2 | 1.8.2 | 2026-06-20T14:11:27Z | current-release |
| playwright-core | 1.61.0-alpha-1778188671000 | 1.61.0-alpha-1778188671000 | unknown | blocked |
| docker.io/library/ruby | 3.4-trixie@sha256:48ecc7a76bacf6fc0da5f6c7a5b43f96461bac68fa571213a8afcf79c461c7b7 | 3.4-trixie@sha256:48ecc7a76bacf6fc0da5f6c7a5b43f96461bac68fa571213a8afcf79c461c7b7 | unknown | unknown |
| docker.io/denoland/deno | bin-2.9.9@sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9 | bin-2.9.9@sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9 | unknown | unknown |
| docker.io/floci/floci | 2.3.0@sha256:e0b292df4dc9559b7b1bf4f51bdda4bb8e269276236438cd03cae661260ea8a9 | 2.3.0@sha256:e0b292df4dc9559b7b1bf4f51bdda4bb8e269276236438cd03cae661260ea8a9 | unknown | unknown |
| sudo | 1.9.16p2-3+deb13u5 | 1.9.16p2-3+deb13u5 | unknown | unknown |
| playwright-mcp | 0.0.75 | 0.0.75 | unknown | blocked |

No routine release receives an age bypass. The Node advisory exception remains
recorded by #6016, and #6046 owns the Chromium advisory and browser patch proof.
The remaining unknowns above are not evidence of a safe or current version.

## Inventory boundary

There are **16** committed `.yml` workflows at this head, rather than the
brief's 17; their exact names are in the JSON record. The inventory also reads
the Action fallback catalogue and generated workflow templates. Dependabot
configuration templates are distinguished from workflow jobs.

The base provides bash, coreutils, git, curl, ca-certificates, Ruby and Python.
Their effective package versions, and the browser's apt dependency set, remain
unknown without the image. The extra non-version arguments are `CURL_RETRY`,
`PIP_RETRY`, `AGENT_PROVIDERS` and `VIBE_CONTAINER_TOOLS`; retry policy, default
provider set, user and working directory retain their baseline values.
