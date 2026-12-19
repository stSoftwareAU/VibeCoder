# PR Summary — Issue #6016: Node.js 24 runtime pin raised to 24.24.0

## Summary

Raised the container's Node.js 24 runtime from 24.22.1 to 24.24.0, the 9
December 2026 security release. The manifest (`container/tools.json`), the
Containerfile `NODE_VERSION` / `NODE_SHA256_*` build arguments and
`.node-version` move together. The AMD64 and ARM64 digests are copied from the
release's PGP-signed SHASUMS256, and the build's `sha256sum -c` check is
unchanged. A new test holds all three pins at or above the 24.24.0 floor on the
24 line and checks the digests against the signed values. A new supply-chain
gate rule, `node-version-drift`, fails when `.node-version` names a different
release from the manifest's `node` toolchain, or when the manifest does not
parse. A further test checks that the separately pinned npm 12.2.1 keeps its own
checksum and that its published `engines.node` range accepts the pinned Node.
The rebuilt-image and CI evidence is not recorded yet. Part of #6016.

## Spec

### Intent and Rationale

- Node 24.22.1 predates the 9 December 2026 security release (16 CVEs; four
  High: CVE-2026-143941, CVE-2026-143942, CVE-2026-143943, CVE-2026-143948).
  24.24.0 is the fixed version and the newest 24.x release (GitHub releases of
  `nodejs/node`: v24.24.0 on 2026-12-09, v24.23.0 on 2026-11-30).
- The change stays on Node 24 LTS, as the issue asks. It does not touch the Node
  26 JSON.parse advisory or the generated CI workflows.

### Essential Design Decisions

- The existing owners stay the validators: `findContainerfileViolations` keeps
  the Containerfile ARGs in line with the manifest, and the existing
  `.deno-version / .node-version` test in `workflow_hardening_test.ts` keeps
  `.node-version` in line with the ARG. The new test adds only the floor, the
  signed-digest record and a drift check. It reuses `parseSemver` /
  `compareSemver` and `clearsMinimumAge`.
- No release-age exemption was used. 24.24.0 was ten days old when adopted, so
  it cleared the routine 24-hour window. The Issue #5878 advisory exemption
  (`quarantine_exemption.ts`) covers only npm and crates.io and was not needed.
- `.node-version` gets a production validator. Before, the only check that it
  agreed with the image was an inline equality in `workflow_hardening_test.ts`,
  which no test can feed a mismatched input. `findNodeVersionDrift` in
  `worker/deno/lib/supply_chain_gate.ts` is now the gate's `node-version-drift`
  rule, and the tests drive it with a drifted value. It compares against the
  manifest, while the #4403 test compares against the Containerfile ARG. The
  spec reviewer called it traceable, but noted it goes beyond a test and
  overlaps the #4403 invariant. It is a gate rule rather than a test-only helper
  because `CODING-STANDARDS.md` forbids test-only production members.
- The `findNodeVersionDrift` unit test lives in its own file,
  `node_version_drift_6016_test.ts`. The floor and checksum tests must still
  load when the base production files are restored: an import of an export the
  base lacks would stop the whole file before any test runs. Cited test names
  carry no apostrophe, which the worker's name extraction stops at.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@2758a5a100c7 — since
  2026-12-18T21:39:54Z (issue opened). The worker's own check was unverified.
  - I listed the commits myself with
    `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-18T21:39:54Z&path=<file>"`
    for `container/tools.json`, `container/Containerfile`, `.node-version` and
    `INTENT.md`. Each returned 0 commits.
  - Classification: **actionable**.
- `nodejs.org` is refused by this run's egress proxy
  (`CONNECT tunnel failed, response 403`), so the digests were taken from the
  same signed SHASUMS256 block, which the Node project publishes in
  `nodejs/nodejs.org`.
  - Source: `apps/site/pages/en/blog/release/v24.24.0.md`.
  - `gpg --verify` reported `Good signature from "Antoine du Hamel"`, key
    `5BE8A3F6C8A5C01D106C0AD820B1A390B168D356`. The key was fetched from
    `nodejs/release-keys` and is listed as a releaser in the `nodejs/node`
    README.
- The same proxy refusal means no image could be built in this run. The defined
  `spec-reviewer` and `standards-reviewer` agents returned
  `You've reached your Fable limit` (HTTP 429), so both reviews ran as
  general-purpose sub-agents with the same brief and only the diff (plus the
  issue body or `CODING-STANDARDS.md`).

## Evidence

Backend, container-definition and test change; no UI file is touched.

| Pin                                                         | Before            | After                                                              |
| ----------------------------------------------------------- | ----------------- | ------------------------------------------------------------------ |
| Version (`tools.json`, `ARG NODE_VERSION`, `.node-version`) | 24.22.1           | 24.24.0                                                            |
| `node-v24.24.0-linux-x64.tar.xz` (amd64)                    | `6c172a9a…095e6`  | `e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17` |
| `node-v24.24.0-linux-arm64.tar.xz` (arm64)                  | `dbabf7a1…ca336e` | `1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31` |

- **Stale images:** `container/Containerfile` and `container/tools.json` are
  enumerated inputs of the image hash
  (`worker/deno/lib/container_image_hash.ts`), so the bump yields a new
  `vibe-coder:<hash>` tag rather than reusing a cached 24.22.1 image. This is
  covered by the existing
  `container_image_hash_test.ts::computeContainerImageHash - changing any enumerated input changes the hash`
  and `::container/ - every committed container file is enumerated`. The changed
  `ARG` values also invalidate the Node layer cache.
- **npm stays on its own pin:** npm 12.2.1 is unchanged. This run read
  `registry.npmjs.org/npm/12.2.1`, which reports `engines.node`
  `^22.22.2 || ^24.15.0 || >=26.0.0`, and downloaded `npm-12.2.1.tgz`. Its
  SHA-256, `228bd64a…adab9a67`, equals the manifest's `noarch` pin. The new
  `npm pin` test records both values and checks that the range accepts the
  pinned Node. The cspell (`node >=22.18.0`) and npm notes in `tools.json` now
  name 24.24.0. Graft's header rebuild, the Playwright launch probe and the
  provider layer are unchanged Containerfile steps that run in the image build.
- **Gate on the real tree:** `supply-chain-gate --repo ../..` reported no
  findings at the head. With `.node-version` temporarily set to `24.22.1` it
  reported
  `.node-version:1: [node-version-drift] .node-version names Node "24.22.1" but container/tools.json pins 24.24.0; set both to the same release`.
- **Regenerated inventory:** `docs/audits/dependency-inventory.md` was
  regenerated with `supply-chain-gate --write-inventory`; only the two Node rows
  changed.
- **Issue numbers this diff adds as provenance:**
  - #6016: Security: update VibeCoder Node.js 24 runtime and container to
    patched 24.24.0 or later
  - #5878: Security fixes skip the 24h dependency quarantine; only routine bumps
    wait
  - #4403: Add measured Apple egress containment before worker claims. This is
    cited only because the existing test the new comment names,
    `workflow_hardening_test.ts`, already carries "(Issue #4403)" in its name;
    the title does not match that test.
  - #6022 (open): Verify #6016 after deployment.
- **Original trigger closed:** the trigger is a container image built with Node
  24.22.1, which lacks the December 2026 fixes. Every source of the pin now
  names 24.24.0, and the build downloads exactly that tarball and refuses it
  unless its SHA-256 matches the signed digest. The new floor test fails if any
  of the three sources drops below 24.24.0 or leaves the 24 line. The two
  existing consistency checks fail if they disagree. No path is left that
  installs an older Node: the provider and toolchain layers use this runtime,
  and the bundled npm is replaced by its own pin.

```mermaid
flowchart LR
    A[".node-version 24.24.0"] -- "Issue #4403 test" --> B["Containerfile ARG NODE_VERSION"]
    B -- "findContainerfileViolations" --> C["tools.json node 24.24.0 + sha256"]
    C --> D["image hash → new vibe-coder tag"]
    B --> E["build: curl tarball → sha256sum -c → node --version"]
    F["signed SHASUMS256 (gpg verified)"] -- "new test: digests + 24.24.0 floor" --> C
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Automated manifest/Containerfile/.node-version consistency and
  checksum validation tests pass; exercise mismatch failure and the
  advisory-aware release-age policy. Both architectures build/verify through
  normal CI; record image digest and `node --version` from rebuilt images
  (>=24.24.0). Verify new VibeCoder markdown-lint CI runtime and run relevant
  provider/tool smoke tests with synthetic inputs, no live credentials —
  evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - the image, manifest and .node-version are at or above the 24.24.0 security floor`,
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - checksums match the digests recorded from the signed SHASUMS256 of the release`,
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::findContainerfileViolations - reports a Node version or checksum ARG that drifts from the manifest`,
  `worker/deno/tests/node_version_drift_6016_test.ts::findNodeVersionDrift - reports a .node-version that drifts from the Node in the manifest`,
  `worker/deno/tests/supply_chain_gate_test.ts::supply-chain-gate: a .node-version that differs from the node toolchain in the manifest fails with node-version-drift (Issue #6016)`,
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - the adopted release cleared the 24-hour release-age window`,
  `worker/deno/tests/workflow_hardening_test.ts::.deno-version / .node-version - agree with the container image's pins (Issue #4403)`
  — reviewer: partial — reason: done here: the consistency and checksum tests
  pass, and mismatch failure is exercised for the Containerfile ARGs and
  `.node-version`. Still outstanding:
  - The release-age test covers only the routine 24-hour window. The advisory
    exemption is not exercised for Node; it covers only npm and crates.io.
  - No image was built (no container runtime here, and nodejs.org is refused
    with CONNECT 403). So no image digest or `node --version` is recorded.
  - Normal CI has no arm64 builder; `container-build.yml` runs only on
    `ubuntu-latest`.
  - The markdown-lint CI run on 24.24.0 and the provider/tool smoke tests
    (Gemini, Playwright, markdownlint-cli2, Graft) wait for the PR's CI.
  - The spec review was re-run over the diff that has the new npm test, and
    still returned partial for these reasons.
- **partial** — Verify npm remains governed by its own pin and is compatible;
  preserve Graft's header installation and provider CLI/toolchain compatibility
  (Gemini, Playwright, markdownlint-cli2). Rebuild and publish through the
  standard container release pipeline, ensuring neither cached old layers nor
  stale image tags silently preserve the vulnerable runtime — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::npm pin - the separately pinned npm accepts the pinned Node and keeps its own checksum`,
  `worker/deno/tests/container_image_hash_test.ts::computeContainerImageHash - changing any enumerated input changes the hash`
  — reviewer: partial — reason: done here: the new test shows npm keeps its own
  pin and checksum (equal to the registry tarball's SHA-256), and that npm
  12.2.1's published `engines.node` accepts Node 24.24.0 and rejects 24.14.0.
  The generic image-hash test guards against a stale tag. Still outstanding:
  - Graft's header install, Gemini, Playwright and markdownlint-cli2 have not
    been checked in a built image; no image could be built here.
  - Nothing has been rebuilt or published through the container release pipeline
    (after merge, #6022).
  - No test shows that cached old layers cannot keep the vulnerable runtime.
- **met** — Stay on Node 24 LTS and update to >=24.24.0 (newest appropriate
  patched 24.x version under the existing release-age policy), keeping the
  manifest, Containerfile ARG and .node-version synchronised — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - the image, manifest and .node-version are at or above the 24.24.0 security floor`
  — reviewer: met
- **met** — Obtain the real official AMD64 and ARM64 release archive checksums
  from upstream authenticated release metadata; validate both, and retain the
  checksum verification during build — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - checksums match the digests recorded from the signed SHASUMS256 of the release`,
  `container/Containerfile` `sha256sum -c` — reviewer: met (per the PR's record;
  the reviewer could not re-fetch nodejs.org)
- **met** — Record the advisory and affected/fixed versions (owner
  clarification) — evidence: the `node` notes in `container/tools.json` —
  reviewer: met
- **met** — Keep the generated/floating CI workflow rollout separate from this
  exact runtime pin fix — evidence: the diff touches nothing under
  `.github/workflows/` or `workflow_definitions.ts` — reviewer: met
- **unrequested** — regenerated `docs/audits/dependency-inventory.md` —
  reviewer: unrequested — reason: the supply-chain gate's `inventory-stale` rule
  requires the inventory to match the tree, so any pin change regenerates it.
- **unrequested** — `toolchain_selfcheck_test.ts` `node` fixture built from the
  manifest entry — reviewer: unrequested — reason: the literal `v24.22.1` would
  go stale with the bump, and no 24.24.0 image output could be captured here; it
  follows the `uv` fixture's pattern.
- **unrequested** — the cspell note in `container/tools.json` now names Node
  24.24.0 — reviewer: unrequested — reason: the note stated the current pin, so
  the bump made it false.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY: the new npm test hand-copied npm's `engines.node` into
  range objects and re-implemented caret / `>=` matching — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts` (`enginesAcceptNode`) —
  reason: fixed in this diff (the published range string is recorded as is and
  checked with `versionMatchesRequirement` from `lib/cargo_requirements.ts`)
- **violation** — fail loud: an unparseable `container/tools.json` made
  `findNodeVersionDrift` return no finding — evidence:
  `worker/deno/lib/supply_chain_gate.ts` (`findNodeVersionDrift`) — reason:
  fixed in this diff (a parse failure is now a `node-version-drift` finding on
  `container/tools.json`, tested in `node_version_drift_6016_test.ts`)
- **violation** — twinned rule: the `.node-version` agreement is now owned by
  `node-version-drift`, but the 6016 test comment named only the older checks,
  and the `workflow_hardening_test.ts` equality assertion remains — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts:67`,
  `worker/deno/tests/workflow_hardening_test.ts:99` — reason: comment fixed in
  this diff; the #4403 assertion is left as is. It compares against the
  Containerfile ARG, not the manifest, and removing an existing test was out of
  scope.
- **violation** — redundant test: the Node-specific stale-tag test proved only
  what `container_image_hash_test.ts` already proves — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts` (removed test) — reason:
  fixed in this diff (test removed)
- **violation** — the new gate test re-implemented `makeCleanTreeWithInventory`
  — evidence: `worker/deno/tests/supply_chain_gate_test.ts:185` — reason: fixed
  in this diff (the helper takes an optional tree and the test uses it)
- **violation** — a test exercising only a test-local helper
  (`nodePinDisagreements`) — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts:131` — reason: fixed in
  this diff (an earlier review)
- **violation** — re-implemented existing in-repo checks and hand-written copies
  of `parseSemver` / `compareSemver` — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts:35` — reason: fixed in
  this diff (an earlier review)
- **clean** — the reviewer checked these and found them compliant:
  - Australian English in every added line.
  - Docs in sync: the gate header comment, the `GateRule` union and the
    `docs/SUPPLY-CHAIN-GATE.md` table all list `node-version-drift`.
  - Naming follows the module's `find*` convention.
  - No test-only production members: `findNodeVersionDrift` is used by
    `runSupplyChainGate`.
  - No source-text grep tests and no dummy assertions; the drift tests have
    passing and failing cases.
  - The gate wiring is covered end to end.
  - Commit safety and attribution lines.
  - The lenient manifest parse matches `containerToolsSection`.

## Test Plan

- Added `worker/deno/tests/node_runtime_24_pin_6016_test.ts` with five tests. It
  imports only exports the base branch already has, so it loads when the base
  production files are restored:
  - **`Node pin - the image, manifest and .node-version are at or above the 24.24.0 security floor`:**
    each of the three committed values parses, is on the 24 line and is at least
    24.24.0.
  - **`Node pin - checksums match the digests recorded from the signed SHASUMS256 of the release`:**
    the manifest and Containerfile digests equal the recorded signed values.
  - **`findContainerfileViolations - reports a Node version or checksum ARG that drifts from the manifest`:**
    the committed files report no `NODE_` violation (allowed control). A stale
    `NODE_VERSION` and a zeroed `NODE_SHA256_ARM64` are each reported.
  - **`Node pin - the adopted release cleared the 24-hour release-age window`:**
    the release clears the window at adoption (positive case) but not 23 hours
    after publication (negative case).
  - **`npm pin - the separately pinned npm accepts the pinned Node and keeps its own checksum`:**
    the manifest's npm `noarch` digest equals the registry tarball's recorded
    SHA-256. The recorded `engines.node` range accepts the pinned Node and
    rejects 24.14.0 (control). The Containerfile `NPM_` ARGs agree with the
    manifest. It passes on the base files too (24.22.1 is also accepted), so it
    guards compatibility rather than the security fix.
- Added `worker/deno/tests/node_version_drift_6016_test.ts` with
  **`findNodeVersionDrift - reports a .node-version that drifts from the Node in the manifest`:**
  the committed `.node-version` gives no finding (allowed control). `24.22.1`
  gives one `node-version-drift` finding on `.node-version`. A manifest that
  does not parse gives one finding on `container/tools.json`.
- Added to `worker/deno/tests/supply_chain_gate_test.ts`:
  **`supply-chain-gate: a .node-version that differs from the node toolchain in the manifest fails with node-version-drift (Issue #6016)`**.
  It runs the whole gate on fixture trees (built with the shared
  `makeCleanTreeWithInventory`) that have a `node` toolchain at 24.24.0. With
  `.node-version` at 24.19.0 the only finding is `node-version-drift`; with
  24.24.0 there are no findings.
- **Red with the rule disabled:** with `findNodeVersionDrift` forced to return
  no findings, both drift tests failed (63 passed, 2 failed). Restored, all
  passed. This was checked before the parse-failure case was added.
- **Red on base, green at head (the security-fix replay):** in a disposable
  clone at the head, the base versions of every modified non-test file
  (`.node-version`, `container/Containerfile`, `container/tools.json`,
  `docs/SUPPLY-CHAIN-GATE.md`, `docs/audits/dependency-inventory.md`,
  `worker/deno/lib/supply_chain_gate.ts`) were restored and each test below was
  run with `deno test --no-check -A --filter <name>`, as the worker's
  discrimination run does. Each reported `... FAILED` on the base files and
  `... ok` at the head:
  - `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - the image, manifest and .node-version are at or above the 24.24.0 security floor`
  - `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - checksums match the digests recorded from the signed SHASUMS256 of the release`
  - `worker/deno/tests/supply_chain_gate_test.ts::supply-chain-gate: a .node-version that differs from the node toolchain in the manifest fails with node-version-drift (Issue #6016)`
- **Edited existing test:** `worker/deno/tests/toolchain_selfcheck_test.ts` now
  builds its `node` fixture from the committed manifest entry. Its behaviour
  assertions are unchanged, and it still exercises the `v`-prefixed
  version-token rule. It no longer fails on a bump without a fixture edit; that
  check only ever detected a change, and the image build's own `node --version`
  probe stays the check on real output.
- **npm test run:** all five tests in `node_runtime_24_pin_6016_test.ts` passed
  after the npm test was added. `deno fmt`, `deno lint` and `deno check` were
  clean on the file. The full quality gate below predates this test; the worker
  re-runs it.
- **Targeted runs at the final head:** the tests in
  `node_runtime_24_pin_6016_test.ts` and `node_version_drift_6016_test.ts`, plus
  `supply_chain_gate_test.ts`, `workflow_hardening_test.ts`,
  `container_manifest_test.ts` and `toolchain_selfcheck_test.ts`, all passed.
  `deno fmt`, `deno lint` and `deno check` were clean on the touched files.
- **Left as is:** the `.node-version` equality assertion in
  `workflow_hardening_test.ts` (Issue #4403). The standards reviewer flagged it
  as a second copy of the rule that `node-version-drift` now owns. It checks
  against the Containerfile ARG rather than the manifest, and removing an
  existing test was out of scope for this pass.
- **Targeted runs before this pass:** the new test file plus
  `container_manifest_test.ts`, `workflow_hardening_test.ts`,
  `toolchain_selfcheck_test.ts` and `supply_chain_gate_test.ts` all passed.
  `deno fmt --check`, `deno lint` and `deno check` were clean on the touched
  tests. `semgrep --config p/default` reported 0 findings on the new test.
- **Full gate at the final head:** `timeout 1750 ./quality.sh < /dev/null` at
  `0bbf1ab5b0` exited 0 with `Result: PASSED (with skipped checks)`. Every stage
  passed, including semgrep, gitleaks, markdownlint and the Deno tests (1058s),
  lint, type check and fmt. Config integration and checkov were skipped by
  default: checkov is not on PATH, and CI runs it.
  - An earlier run at `ab5bb8e010` failed on semgrep `detect-non-literal-regexp`
    in the new test. It was fixed in `397667899e` with literal regexes.

## Merge verification

- Pending: the PR's CI. This covers the Container Build (amd64 image build,
  in-image probes and gate) and the markdown-lint job on Node 24.24.0 from
  `.node-version`.
- Pending: routine code review.

## Not done

- No image was built or run here, and no image digest or `node --version` output
  was recorded; this is external, as above. The arm64 build has no CI builder.
- The advisory-exemption path was not exercised, because it covers only npm and
  crates.io and no exemption was needed.
- npm compatibility is checked against npm's published `engines.node` range
  only. npm has not been run on Node 24.24.0, because no 24.24.0 binary could be
  fetched here.
- No rebuild or publish through the release pipeline. Layer-cache invalidation
  is not tested; only the stale-tag case is, by the existing hash tests. Graft
  and provider compatibility, and the markdown-lint and smoke-test runs, wait
  for the PR's CI and #6022.
- The CVE identifiers were taken from the `nodejs/node` v24.24.0 release notes
  and not cross-checked against a CVE database.
