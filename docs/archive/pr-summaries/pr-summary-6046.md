## Summary

Pin Chromium/headless shell 161.0.8219.4, revision 1260, and FFmpeg 1013 for
AMD64 and ARM64. Keep MCP 0.0.88's exact alpha driver, verify its external
browser before navigation, and require cached dependencies in baked images.
Repair the native smoke probe and record verified hashes, execution and fleet
findings. Refresh seeded npm metadata on existing volumes and run native image
checks for changes to the browser launcher and probes. Part of #6046; image
publication and three owning-repository remediations remain.

## Spec

### Intent and Rationale

- MCP's driver-default browser lacks the verified fix. Stable Playwright 1.66.1
  supplies the patched external browser; both native integrations passed on
  `37ccd757aac6`.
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
  keys. Entrypoint seeding atomically refreshes seeded npm registry metadata;
  existing package files and metadata for packages outside the seed survive.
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
  `167695ba639c9ef3fda0a0fc196612511afe9f66`. The subsequent
  existing-volume npm metadata and native-check path changes passed both
  native builds in [Quality](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50888391536).
- AutoTrader #9282 owns its PWA remediation and independently selected the same
  verified bundle. Three other accessibility workflows have immutable source
  references and concrete remediation targets, but no owning-repository fix
  issue or PR was found.
- Release 2.20.9 predates this change. Its successful standard release run
  published only an attested tool manifest; that workflow has no OCI publisher
  or dispatch entry point, and no approved image publication target is defined.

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
- Read the pre-warmed Deno cache section in `docs/CONTAINER-IMAGE.md` and
  updated its seeding contract. The provenance report now links release
  readback, immutable fleet workflow sources and AutoTrader's
  [matching bundle decision](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/9282#issuecomment-7921386540).
- Refreshing seeded npm metadata at startup restores offline resolution
  for configurations produced by both screenshot setup and
  per-run `agent_mcp_config.ts`; the native upgrade probe uses the generated
  command. `detect-image-changes.sh` now includes all six browser production and
  smoke paths, each exercised through the real filter with an isolated edit.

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

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Real browser and MCP smoke tests on AMD64 and ARM64 using
  synthetic inputs, screenshot, navigation and default headless-shell path;
  report actual Chromium version, selected artifact/revision and advisory patch
  evidence. Confirm no old/vulnerable executable can be selected via PATH, stale
  layer or cache. Deterministic mismatch/unsafe-floor regression tests for
  manifest/installer/lock/CI, with clean CI and existing containment tests. —
  evidence: native runs `50875458430` and `50888391536`, browser security and
  manifest regressions and the existing-volume upgrade probe — reviewer:
  partial — reason: required CI must rerun after the sweep ledger correction
  — remaining: merge-verification-only
- **missing** — Publish rebuilt images through the standard release pipeline
  once green. Record image digests and release status; separate later
  operational fleet rollout verification from code-only acceptance so it does
  not hold delivery. — reviewer: missing — reason: no image publication was
  performed. The standard `release-tag.yml` publishes source tags and a tool
  manifest only; release 2.20.9 and run `50713044399` predate this change.
  Registry image digests are none; candidate configuration digests are recorded
  separately. A registry destination and publication process remain undefined;
  operational fleet rollout is a separate later check.
- **partial** — Review all other fleet CI browser uses and link applicable
  repo-specific remediation (not merely a checklist). Coordinate with
  AutoTrader's PWA browser fix. Do not delay the security release behind the
  routine tool refresh. — evidence: provenance report's immutable source
  references and AutoTrader #9282 coordination receipt — reviewer: partial —
  reason: GRQ-validation, GRQ-FX-validation and NEAT-AI-Explore have concrete
  remediation targets, but no linked owning-repository fixes. No applicable
  existing issue or PR was found, and this pass must not create follow-up
  issues. The indexed-source audit does not inventory unindexed repositories or
  live runner binary versions. This delivery remains independent of #6017.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — Independent reviewer checked shared pin ownership, KISS/DRY,
  scoped permission denials, verified executable selection, cache identities,
  workflow validation and retained regression protection, plus atomic seeded
  metadata refresh, private temporary files, real filter regressions and the
  production-seeding offline upgrade probe. The manual now distinguishes mutable
  metadata from preserved package payloads.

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
- The entrypoint metadata regression and the six-path image-filter regression
  both failed before their production fixes. The native smoke's
  `verifyCacheUpgrade` also passed locally under `unshare -Urn`:
  previous-release MCP metadata reproduced the cached-only resolution failure;
  production entrypoint seeding made the real generated command return
  `Version 0.0.88`; removing the actual package directory still caused
  cached-only refusal. This local check used real cached npm dependencies and a
  synthetic browser reporting the expected version; it does not replace native
  browser execution.
- `deno task test tests/container_entrypoint_test.ts
  tests/container_image_change_filter_test.ts`:
  **62 passed, 0 failed**, including payload/nonseed-metadata preservation and
  the existing unrelated documentation skip control. Both suites are integration
  suites, so they were run directly rather than relying on the unit runner's
  skipped registrations.
- `deno task check:manifests`: **958 passed, 0 failed, 1 ignored** after the
  disposable manual npm-cache fixture was removed. All test commands used stdin
  from `/dev/null`.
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
  checksum/path refusals still reach the same checks. The base assumed that
  MCP’s driver version also selected the baked browser. The patched browser
  requires a separate stable installer. The image must still match that pin
  and the seed must retain MCP's exact alpha dependencies. Coverage lives in
  `worker/deno/tests/container_manifest_test.ts::container/ - the baked browser matches the version the MCP server uses`
  and
  `worker/deno/tests/container_manifest_test.ts::container/deno-seed - pins agree with screenshot.ts, the Containerfile ARG and the worker lockfile (Issue #4392)`.
  Audit fixtures gained valid caches so
  existing schedule/permission tests still reach their named rules.
- Scoped corpus runs: both workflow files produced four expected base findings;
  the Containerfile/manifest pair produced four expected unsafe-bundle findings.
  Head findings: zero; observed false positives/negatives: zero in these
  corpora. Wrapped/commented YAML, missing/disabled/masked probes, and
  stale/partial cache keys are covered. Archive/test prose is outside these
  validators' input scope.
- Earlier full `./quality.sh`: **passed with skipped checks** on the earlier
  implementation. Config integration was skipped
  (`deno or .config.json not available`); Checkov was skipped because its pinned
  binary/image is absent. Unit tests, lint, type check, format, manifests,
  workflow hygiene, Markdown, Mermaid, Semgrep and Gitleaks passed. Subsequent
  test-fixture refinements passed the focused suite.
- Targeted Deno formatting, lint and type checks, ShellCheck, actionlint,
  Markdownlint and `git diff a746adfbf --check` passed for this retry's changes.
  The full branch whitespace check still reports the earlier blank line at
  `.github/workflows/container-build.yml:758`; it is outside the requested
  fixes. The summary check reports zero blocked and zero unchecked gates with
  the issue body and labels supplied; acceptance closure and reproduction were
  reported not applicable by that CLI. The worker lock adds only the stable
  browser import; the seed lock follows MCP and the stable installer/core
  imports.

## Deno regression avoided

The verifier and probes use Deno's imports and seeded dependency cache; no Node
package manifest, lockfile or test framework was introduced.

## Merge verification

Both native Container Build jobs, both advisory qualification jobs and
Checkov passed in Quality run `50888391536` on `37ccd757aac6`. The earlier
draft run skipped all eight dependencies and closed the aggregate gate.
The ready run failed validation because `top-up-6046` recorded a feature
commit as its sweep baseline. The ledger now records the merge base with
`origin/main` (`684ce0443fd4`), which survives squash merging.

The workflow's `sweep-drift` ancestry check failed locally before the
correction and passed afterwards with zero unowned paths. The targeted
`deno task test:unit` run passed all 212 tests across
`worker/deno/tests/lib_sweep_coverage_test.ts`,
`worker/deno/tests/lib_sweep_top_up_files_test.ts`,
`worker/deno/tests/sweep_drift_command_test.ts` and
`worker/deno/tests/container_manifest_test.ts`. The aggregate Quality result
for the corrected ledger awaits a pushed run.

The standard release readback is recorded in the provenance report. No OCI
publication has occurred and no registry manifest digest is claimed. The
owning-repository routing records are under the provenance report's
remediation-target sections and `docs/ISSUE-ROUTING.md`.

Not performed: OCI publication, operational fleet rollout, changes in the three
external repositories, local Checkov and local config integration.
