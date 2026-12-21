## Summary

Select verified Chromium/headless shell 161.0.8219.4, revision 1260, with
FFmpeg 1013 on AMD64 and ARM64. Keep MCP 0.0.88's exact alpha driver and
verify its external executable before navigation. Preserve the checkpointed
image/audit cache fixes. Part of #6046; native candidate execution and release
publication are not yet verified.

## Spec

### Intent and Rationale

- MCP's bundled revision 1259 lacks the fix. Stable installer 1.66.1 supplies
  revision 1260; its upstream source contains the original Chromium fix.
- Both architectures use verified Chrome for Testing archive layouts and hashes.

### Essential Design Decisions

- `playwright_bundle.ts` owns the accepted bundle. MCP dependencies are retained,
  rather than substituted; its launcher passes the verified executable explicitly.
- The outer verifier reads the trusted worker config for its exact browser import.
  The MCP child retains `--no-config`; both retain `--no-lock`, permission denials,
  secret blanking and disposable profiles. A narrow optional WSL-probe shim
  preserves Deno's proc-file denial instead of granting additional permissions.
- Minimum-age configuration/exclusions remain unchanged. The selected npm
  releases already clear the configured window; no routine-update bypass exists.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@684ce0443fd4 — since 2026-12-20T19:34:05Z (issue opened) — NOT verified: `browsers.json` is named without a directory and is not a file at the root of main, so it was not checked; `dependency-audit.yml` is named without a directory and is not a file at the root of main, so it was not checked.
  Classification: **actionable**. Manual GitHub API checks found no newer
  default-branch commits for the actual manifest, installer, seed and workflow
  paths. `INTENT.md` returns 404. `browsers.json` belongs to the npm package.
- #6017 excludes browser remediation; AutoTrader #9282 remains open.
- Official downloads return HTTP 403 locally. The authorised archive job below
  verified both architectures without an egress exception or alternate mirror.

## Evidence

- [Archive verification job](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50855992609/job/156964966679)
  verified npm SHA-512, ZIP integrity, executable layouts and six archive hashes.
  [Provenance](../../security/chromium-6046-provenance.md) records those hashes and
  Chromium fix ancestry. That run predates the patched native probes.
- `worker/deno/tests/setup_screenshot_test.ts::CVE-2026-155242 selects the verified patched installer and compatible MCP`
  failed against the unchanged base production function (old MCP/installer pins)
  and passed after remediation. No exploit reproduction is claimed.
- Static trigger closure: build-time hashes and metadata checks select the
  verified browser, and the MCP launcher refuses other reported versions before
  navigation. It forces one executable argument, preventing a stale PATH/cache
  or unverified explicit path from silently selecting the old browser.
- Scoped MCP CLI startup reported `Version 0.0.88`. The live synthetic probe
  rejected this worker's old baked binary with `Unexpected browser 149.0.7827.0`
  before navigation. Patched-image execution remains pending.
- Provenance: #6046 — Critical CVE-2026-155242: upgrade baked Chromium,
  Playwright MCP and matching CI browser tests; #6017 — Refresh every VibeCoder
  container tool and provider to the current eligible upstream release;
  GRQ-AutoTrader #9282 — Critical CVE-2026-155242: upgrade GitHub Actions PWA
  Playwright/Chromium to verified patched browser.

```mermaid
flowchart LR
    A[Official archives and npm integrity] --> B[Manifest and image checks]
    B --> C[Stable browser revision 1260]
    S[Seed locks and architecture] --> H[Image and audit cache identities]
    C --> V[Runtime version verifier]
    V --> M[MCP exact driver with explicit executable]
    C --> N[Native offline browser and MCP probes]
```

## Acceptance Criteria

- **missing** — Real browser and MCP smoke tests on AMD64 and ARM64 using synthetic inputs, screenshot, navigation and default headless-shell path; report actual Chromium version, selected artifact/revision and advisory patch evidence. Confirm no old/vulnerable executable can be selected via PATH, stale layer or cache. Deterministic mismatch/unsafe-floor regression tests for manifest/installer/lock/CI, with clean CI and existing containment tests.
  reason: Native candidate image jobs and full quality gate have not yet been observed.
- **missing** — Publish rebuilt images through the standard release pipeline once green. Record image digests and release status; separate later operational fleet rollout verification from code-only acceptance so it does not hold delivery.
  reason: external: the standard release pipeline follows approved merge; this
  agent does not merge its own PR. No candidate publication digest exists yet.
- **missing** — Review all other fleet CI browser uses and link applicable repo-specific remediation (not merely a checklist). Coordinate with AutoTrader's PWA browser fix. Do not delay the security release behind the routine tool refresh.
  reason: external: AutoTrader #9282 is linked; indexed-source review also found
  GRQ-validation and GRQ-FX-validation workflows without applicable open browser
  issues. Their owning repositories are not declared dependencies of this repo;
  this branch cannot change their workflows. The provenance names the exact paths.

## Test Plan

- Targeted checks: **384 passed, 0 failed, 1 ignored** across
  `worker/deno/tests/browser_security_6046_test.ts`,
  `worker/deno/tests/setup_screenshot_test.ts`,
  `worker/deno/tests/container_manifest_test.ts`,
  `worker/deno/tests/agent_mcp_config_test.ts`,
  `worker/deno/tests/container_image_hash_test.ts`,
  `worker/deno/tests/container_arm64_build_6016_test.ts`,
  `worker/deno/tests/container_build_probe_paths_test.ts`,
  `worker/deno/tests/container_containment_test.ts`,
  `worker/deno/tests/audit_config_test.ts`,
  `worker/deno/tests/workflow_hardening_test.ts` and
  `worker/deno/tests/agent_containment_limits_3701_test.ts`.
  The ignored live container test requires an unavailable local container engine;
  deterministic containment checks passed.
- New tests cover unsafe/future versions, revision mismatch, every browser
  checksum ARG, runtime executable overrides, optional WSL denial, offline
  network enforcement, and both jobs' missing/disabled/masked/wrapped probes.
  Existing browser fixtures now carry the approved version and metadata so their
  checksum/path refusals still reach their original checks. No assertions removed.
- Worker import map, stable installer/core, manifest/ARGs and seed/driver locks
  are checked together. Existing cache regressions remain in place.
- Type checks, targeted lint/format, shellcheck, actionlint, `git diff --check`
  and regenerated supply-chain inventory passed. Full quality remains pending.

## Merge verification

Native patched-image probes, full quality, release publication/digests and later
operational rollout are not yet verified. No independent review marker is
claimed: this executor was explicitly instructed not to delegate.

Not checked: publication, operational rollout and the native/quality results above.
