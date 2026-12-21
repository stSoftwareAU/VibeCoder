## Summary

Pin Chromium/headless shell 161.0.8219.4, revision 1260, and FFmpeg 1013 for
AMD64 and ARM64. Keep MCP 0.0.88's exact alpha driver, verify its external
browser before navigation, and require cached dependencies in baked images.
Repair the native smoke probe and record verified hashes, execution and fleet
findings. Part of #6046; release publication and external repository work
remain.

## Spec

### Intent and Rationale

- MCP's driver-default browser lacks the verified fix. Stable Playwright 1.66.1
  supplies the patched external browser; both native integrations now pass.
- Keep this critical remediation independent of the routine refresh #6017.

### Essential Design Decisions

- `worker/deno/setup/playwright_bundle.ts` owns the accepted bundle. Preserve
  MCP's exact dependencies; the launcher forces one version-verified executable.
- The verifier reads the trusted worker import map; the MCP child retains
  `--no-config`. Both retain `--no-lock`, scoped denials and secret blanking.
  Baked launches add `--cached-only`; host dependency resolution remains
  available. The preload handles only the optional WSL marker's `NotCapable`
  error.
- Seed files contribute to image identity. Both audit caches use the browser
  seed lock, worker lock and architecture, with an exact key and no restore
  keys.
- Minimum dependency age and exclusions stay unchanged. The selected packages
  already clear the configured window; there is no routine-update bypass.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@684ce0443fd4 — since
  2026-12-20T19:34:05Z (issue opened) — NOT verified: `browsers.json` is named
  without a directory and is not a file at the root of main, so it was not
  checked; `dependency-audit.yml` is named without a directory and is not a file
  at the root of main, so it was not checked Classification: **actionable**.
  Manual REST histories for the actual manifest, Containerfile, installer, seed
  and workflow paths returned no newer commits. `INTENT.md` returned 404;
  `browsers.json` belongs to the npm package. Main remained `684ce0443fd4`
  during this run.
- Native CI and the full local gate passed on implementation commit
  `167695ba639c9ef3fda0a0fc196612511afe9f66`. Later changes refine test
  fixtures, comments and documentation; production behaviour and probe code are
  unchanged.
- AutoTrader #9282 remains open and owns its PWA remediation. Indexed-source
  review found three additional accessibility workflows; their exact source
  paths and remediation targets are recorded in the provenance report.
- The committed release workflow publishes source tags and attested tool
  manifests, not OCI images. No approved OCI publication target was supplied.

## Evidence

- [Native CI](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50875458430)
  passed on both architectures with networking disabled and freshly seeded
  module caches: explicit Chromium, default headless shell, MCP explicit/default
  navigation, inline snapshots and PNG capture. Stale PATH/cache candidates did
  not win; an old explicit browser was refused.
- Actual browser/shell: **161.0.8219.4**, revision **1260**. MCP CLI:
  **0.0.88**; reported Playwright driver: **1.67.0-alpha-2026-12-17**. AMD64's
  existing MCP probe captured 7,641 bytes of PNG; in-image checks passed 345
  tests and live containment passed 16 tests with 49 steps. Podman also built.
- [Provenance](../../security/chromium-6046-provenance.md) records upstream fix
  ancestry, npm SHA-512 verification, six archive hashes/layouts, both candidate
  image IDs and fleet remediation targets. Candidate IDs are configuration
  digests, not published registry manifest digests. This is a container/CLI
  change; synthetic browser assertions provide the rendering evidence.
- Security regression:
  `worker/deno/tests/setup_screenshot_test.ts::CVE-2026-155242 selects the verified patched installer and compatible MCP`
  failed against main's production code with its original doubles, reporting MCP
  0.0.75 / installer 1.61.0-alpha-1778188671000, and passed at the head. The
  FileAPI exploit was not reproduced.
- Original trigger closed: the supported baked capture path selects the
  hash-verified browser whose source contains the fix. The launcher rejects an
  old reported version before MCP navigation and forces the selected executable;
  baked launches cannot fetch missing dependencies. There is no trivial
  CHROMIUM_PATH, PATH or stale-cache fallback to the original vulnerable
  browser.
- Provenance issues: #6046 — Critical CVE-2026-155242: upgrade baked Chromium,
  Playwright MCP and matching CI browser tests; #6017 — Refresh every VibeCoder
  container tool and provider to the current eligible upstream release;
  [GRQ-AutoTrader #9282](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/9282)
  — Critical CVE-2026-155242: upgrade GitHub Actions PWA Playwright/Chromium to
  verified patched browser.

```mermaid
flowchart LR
    A[Verified packages and archive hashes] --> B[Browser revision 1260]
    S[Locked dependency seed] --> I[Image and audit cache identities]
    S --> C[Cached-only baked launch]
    B --> V[Browser version verifier]
    V --> M[MCP exact alpha driver and forced executable]
    C --> M
    M --> N[Native offline navigation and PNG checks]
```

## Acceptance Criteria

- **missing** — Real browser and MCP smoke tests on AMD64 and ARM64 using
  synthetic inputs, screenshot, navigation and default headless-shell path;
  report actual Chromium version, selected artifact/revision and advisory patch
  evidence. Confirm no old/vulnerable executable can be selected via PATH, stale
  layer or cache. Deterministic mismatch/unsafe-floor regression tests for
  manifest/installer/lock/CI, with clean CI and existing containment tests.
  reason: CI not yet verified — remaining: merge-verification-only
- **missing** — Publish rebuilt images through the standard release pipeline
  once green. Record image digests and release status; separate later
  operational fleet rollout verification from code-only acceptance so it does
  not hold delivery. reason: external: approval, merge and OCI publication by
  the release operator remain outstanding. The current source-release workflow
  has no OCI publisher or approved registry destination. Publication status is
  not published; registry digests are none. Candidate image IDs are recorded in
  the provenance.
- **missing** — Review all other fleet CI browser uses and link applicable
  repo-specific remediation (not merely a checklist). Coordinate with
  AutoTrader's PWA browser fix. Do not delay the security release behind the
  routine tool refresh. reason: external: AutoTrader #9282 is linked. The
  provenance links concrete remediation targets for GRQ-validation,
  GRQ-FX-validation and NEAT-AI-Explore. No applicable open browser issues were
  found there; writes to these undeclared repositories are outside this run's
  boundary. Those changes were not applied. The audit covers indexed workflow
  source, not unindexed repositories or live runner binary versions.

## Test Plan

- Targeted `deno task test:unit`: **386 passed, 0 failed, 1 ignored** across
  `worker/deno/tests/browser_security_6046_test.ts`,
  `worker/deno/tests/setup_screenshot_test.ts`,
  `worker/deno/tests/container_manifest_test.ts`,
  `worker/deno/tests/container_image_hash_test.ts`,
  `worker/deno/tests/agent_mcp_config_test.ts`,
  `worker/deno/tests/audit_config_test.ts`,
  `worker/deno/tests/workflow_hardening_test.ts`,
  `worker/deno/tests/container_containment_test.ts`,
  `worker/deno/tests/container_arm64_build_6016_test.ts`,
  `worker/deno/tests/container_build_probe_paths_test.ts` and
  `worker/deno/tests/agent_containment_limits_3701_test.ts`. The ignored live
  containment case lacks a local engine; the required native AMD64 containment
  run passed. Named paths were checked with `git ls-files`.
- The pin regression above went red on main and green at the head. The new
  `baked MCP launch refuses dependency downloads with a host control`
  registration also failed against base production code (zero cached-only flags
  versus two) and passed at the head. Its focused base run copied that
  registration with base-compatible imports, without the other new helper tests
  or changed doubles.
- Security tests cover unsafe/future versions, hostile version text, executable
  overrides, optional WSL denial and network-enabled smoke refusal, with
  accepted controls. The host and baked offline-policy fixtures share a browser
  cache path, so only the baked mode decides the dependency policy.
- Existing manifest fixtures now carry approved browser metadata so their
  checksum/path refusals still reach the same checks. The obsolete installer =
  MCP-driver assumption is replaced by explicit stable-browser and exact-driver
  checks. Existing cache, pin, permission and workflow assertions remain; no
  behaviour assertions were removed. Audit fixtures gained valid caches so
  existing schedule/permission tests still reach their named rules.
- Scoped corpus runs: both workflow files produced four expected base findings;
  the Containerfile/manifest pair produced four expected unsafe-bundle findings.
  Head findings: zero; observed false positives/negatives: zero in these
  corpora. Wrapped/commented YAML, missing/disabled/masked probes, and
  stale/partial cache keys are covered. Archive/test prose is outside these
  validators' input scope.
- Full `./quality.sh`: **passed with skipped checks** on the final
  implementation. Config integration was skipped
  (`deno or .config.json not available`); Checkov was skipped because its pinned
  binary/image is absent. Unit tests, lint, type check, format, manifests,
  workflow hygiene, Markdown, Mermaid, Semgrep and Gitleaks passed. Subsequent
  test-fixture refinements passed the focused suite.
- Targeted Deno formatting, lint and type checks, ShellCheck, actionlint and
  `git diff --check` passed. The worker lock adds only the stable browser
  import; the seed lock follows MCP and the stable installer/core imports.

## Deno regression avoided

The verifier and probes use Deno's imports and seeded dependency cache; no Node
package manifest, lockfile or test framework was introduced.

## Merge verification

The native Container Build passed. Ready-PR Quality, advisory qualification,
Checkov and review have not been observed: draft #6066 deliberately fails its
required Quality gate while its gated jobs are skipped. That is draft gating,
not an observed implementation failure. No independent review marker is claimed;
this executor was instructed not to delegate.

Release readback, after an approved publication target exists:
`docker buildx imagetools inspect "$image_ref"`. The owning-repository routing
records are ready under the provenance report's remediation-target sections and
`docs/ISSUE-ROUTING.md`.

Not performed: OCI publication, operational fleet rollout, changes in the three
external repositories, local Checkov and local config integration.
