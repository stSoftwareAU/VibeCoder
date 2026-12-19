# PR Summary — Issue #6016: Node.js 24 runtime pin raised to 24.24.0

## Summary

Raised the container's Node.js 24 runtime from 24.22.1 to 24.24.0, the 9
December 2026 security release. The manifest (`container/tools.json`), the
Containerfile `NODE_VERSION` / `NODE_SHA256_*` build arguments and
`.node-version` move together. The AMD64 and ARM64 digests are copied from the
release's PGP-signed SHASUMS256, and the build's `sha256sum -c` check is
unchanged. A new test holds all three pins at or above the 24.24.0 floor on the
24 line and checks the digests against the signed values. The rebuilt-image and
CI evidence is not recorded yet. Part of #6016.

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
- `toolchain_selfcheck_test.ts` now builds its `node --version` fixture from the
  committed manifest entry, like the `uv` fixture next to it. No 24.24.0 image
  output was captured here.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@07adc3cef587 — since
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
  `vibe-coder:<hash>` tag rather than reusing a cached 24.22.1 image. The
  changed `ARG` values also invalidate the Node layer cache.
- **npm stays on its own pin:** npm 12.2.1 is unchanged, and its `engines`
  (`^24.15.0`) accept 24.24.0. The cspell (`node >=22.18.0`) and npm notes in
  `tools.json` now name 24.24.0. Graft's header rebuild, the Playwright launch
  probe and the provider layer are unchanged Containerfile steps that run in the
  image build.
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

- **met** — Automated manifest/Containerfile/.node-version consistency and
  checksum validation tests pass — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - the image, manifest and .node-version are at or above the 24.24.0 security floor`,
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - checksums match the digests recorded from the release's signed SHASUMS256`,
  `worker/deno/tests/workflow_hardening_test.ts`,
  `worker/deno/tests/container_manifest_test.ts` — reviewer: met
- **partial** — exercise mismatch failure and the advisory-aware release-age
  policy — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::findContainerfileViolations - reports a Node version or checksum ARG that drifts from the manifest`,
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - the adopted release cleared the 24-hour release-age window`
  — reviewer: partial — reason: the version and checksum mismatch is exercised
  through the production validator. Still left: the `.node-version` mismatch is
  guarded only by the existing inline equality test, with no validator function
  to drive with a bad input, and the advisory exemption is not exercised because
  it covers only npm and crates.io and 24.24.0 cleared the routine window.
- **missing** — Both architectures build/verify through normal CI; record image
  digest and `node --version` from rebuilt images (>=24.24.0) — reviewer:
  missing — reason: external: this run's egress proxy refuses nodejs.org
  (CONNECT 403), so no image could be built here. The PR's Container Build job
  (`quality.yml` → `container-build.yml`, amd64) must build the image and record
  its digest and `node --version`, and an arm64 host must run
  `podman build -f container/Containerfile container/` and record the same;
  post-release checks are tracked in #6022.
- **missing** — Verify new VibeCoder markdown-lint CI runtime — reviewer:
  missing — reason: CI not yet verified — remaining: merge-verification-only
- **missing** — run relevant provider/tool smoke tests with synthetic inputs, no
  live credentials — reviewer: missing — reason: CI not yet verified —
  remaining: merge-verification-only. The image build's own probes (the
  `node --version`, graft native-module and headless-Chromium launch steps in
  `container/Containerfile`) and the quality gate inside the image run in the
  PR's Container Build job.
- **met** — Stay on Node 24 LTS and update to >=24.24.0 (newest appropriate
  patched 24.x version under the existing release-age policy), keeping the
  manifest, Containerfile ARG and .node-version synchronised — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - the image, manifest and .node-version are at or above the 24.24.0 security floor`
  — reviewer: partial — reason: the reviewer had only the diff and could not see
  that 24.24.0 is the newest 24.x. The `nodejs/node` releases API (v24.24.0 on
  2026-12-09 is the latest 24.x) is recorded under Spec, and the review-fix
  commit replaced the test-local helper it flagged with the existing validators.
- **met** — Obtain the real official AMD64 and ARM64 release archive checksums
  from upstream authenticated release metadata; validate both, and retain the
  checksum verification during build — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::Node pin - checksums match the digests recorded from the release's signed SHASUMS256`,
  `container/Containerfile` `sha256sum -c` — reviewer: met
- **partial** — Rebuild and publish through the standard container release
  pipeline, ensuring neither cached old layers nor stale image tags silently
  preserve the vulnerable runtime — evidence:
  `worker/deno/lib/container_image_hash.ts` (unchanged; hashes both changed
  files) — reviewer: partial — reason: the new image tag and layer-cache
  invalidation follow from the changed inputs, but the rebuild and publish
  happen in the release pipeline after merge (#6022).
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

- **violation** — a test exercising only a test-local helper
  (`nodePinDisagreements`) — evidence:
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts:131` — reason: fixed in
  this diff (helper and test removed; agreement stays with the existing
  validators)
- **violation** — re-implemented existing in-repo checks instead of calling them
  — evidence: `worker/deno/tests/node_runtime_24_pin_6016_test.ts:50` — reason:
  fixed in this diff
- **violation** — hand-written copies of `parseSemver` / `compareSemver` —
  evidence: `worker/deno/tests/node_runtime_24_pin_6016_test.ts:35` — reason:
  fixed in this diff (imported from `worker/deno/lib/osv_advisory_scan.ts`)
- **clean** — version and digest agreement across `.node-version`, the
  Containerfile ARGs, `tools.json` and the inventory; docs sweep (remaining
  24.22.1 / 24.19.0 mentions are history notes); Australian English;
  `@std/assert` only and no test-only production members; no source-text grep
  tests; the new pin tests fail on the base pin; the edited
  `toolchain_selfcheck_test.ts` fixture still guards the `v`-prefixed
  version-token rule; commit safety; exact-version plus SHA-256 verification
  retained. The review-enforced rules checked were dummy/"how" tests and "an
  in-repo helper … copied or re-implemented".

## Test Plan

- Added `worker/deno/tests/node_runtime_24_pin_6016_test.ts` with four tests:
  - **`Node pin - the image, manifest and .node-version are at or above the 24.24.0 security floor`:**
    each of the three committed values parses, is on the 24 line and is at least
    24.24.0.
  - **`Node pin - checksums match the digests recorded from the release's signed SHASUMS256`:**
    the manifest and Containerfile digests equal the recorded signed values.
  - **`findContainerfileViolations - reports a Node version or checksum ARG that drifts from the manifest`:**
    the committed files report no `NODE_` violation (allowed control). A stale
    `NODE_VERSION` and a zeroed `NODE_SHA256_ARM64` are each reported.
  - **`Node pin - the adopted release cleared the 24-hour release-age window`:**
    the release clears the window at adoption (positive case) but not 23 hours
    after publication (negative case).
- **Red on base:** with `container/tools.json`, `container/Containerfile` and
  `.node-version` restored from `origin/main`, all four tests failed. The floor,
  checksum and release-age tests failed on 24.22.1. The drift test also failed,
  because its stale-value substitution is a no-op at 24.22.1. At the head all
  four pass.
- **Edited existing test:** `worker/deno/tests/toolchain_selfcheck_test.ts` now
  builds its `node` fixture from the committed manifest entry. Its behaviour
  assertions are unchanged, and it still exercises the `v`-prefixed
  version-token rule. It no longer fails on a bump without a fixture edit; that
  check only ever detected a change, and the image build's own `node --version`
  probe stays the check on real output.
- **Targeted runs on the final head:** the new test file plus
  `container_manifest_test.ts`, `workflow_hardening_test.ts`,
  `toolchain_selfcheck_test.ts` and `supply_chain_gate_test.ts` all passed.
  `deno fmt --check`, `deno lint` and `deno check` were clean on the touched
  tests. `semgrep --config p/default` reported 0 findings on the new test.
- **Full gate:** `./quality.sh < /dev/null` at `397667899e` gave
  `Result: PASSED (with skipped checks)`. Config integration and checkov were
  skipped, as by default: checkov is not on PATH and CI runs it.
  - The first run at `ab5bb8e010` failed on semgrep `detect-non-literal-regexp`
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
- The CVE identifiers were taken from the `nodejs/node` v24.24.0 release notes
  and not cross-checked against a CVE database.
