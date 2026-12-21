# Container and CI refresh — Issue #6017

This record compares the refreshed branch with `main@684ce0443fd4`.
Authoritative release metadata was re-queried on 21 December 2026. Routine
external releases clear the 24-hour floor; no new advisory exemption is used.
Publication times and download integrity are separate evidence. Unknowns remain
unknown, and selected pins are not a deployment report.

## Revalidation

Classification: **partially superseded**.

- #6027 (`6c3cf2fc573f`) delivered Node 24.24.0 and verified distribution hashes.
  #6029 (`8632765fbabc`) added advisory-aware age enforcement and ARM64 CI.
  #6035 (`f08bce801606`, #6015) asserts the effective Node runtime. These
  controls remain intact.
- #5988 (`f91221e0b187`) changed credential staging and integration timeout;
  #6044 retained the provider-selection isolation contract. The refresh changes
  neither credential scope nor the agent account, workdir or provider defaults.
- Earlier deliveries #6030 (`0d09659f607e`) and #6031 (`a7408b6904a9`) refreshed
  nine components, reconciled shared Actions and installed pinned PowerShell in
  CI. Those deliveries are preserved. #6026 and #6034 are closed, unmerged
  attempts; their claimed evidence was not treated as delivery.
- The incomplete checks were repeated through the GitHub commit API for
  `.github/workflows/{cargo-audit,cargo-upgrade,security-tree-sweep,semgrep}.yml`,
  `.node-version`, root `Cargo.lock` and `INTENT.md`, since issue creation.
  There is no root `Cargo.lock` or `INTENT.md`; their histories are empty.
  #6030 touched cargo-upgrade/security-tree-sweep; #6027 touched `.node-version`;
  cargo-audit and semgrep have no intervening commits.
- The branch incorporates current main's replacement-completeness standard.
  Removing Graft's native-rebuild code and checks is intentional: the verified
  0.31.0 package uses WASM grammars. The inline npm source assertions are replaced
  by execution tests of its shared installer. The contributing-guide change
  updates the PowerShell version; it removes no unrelated guidance.
- #6046 remains open and exclusively owns Playwright, MCP, Chromium, FFmpeg,
  browser dependency/seed files and matching CI changes. Browser pins are
  untouched here; final browser parity remains blocked on that delivery.

## Complete selection inventory

The [JSON record](container-refresh-6017.json) contains the upstream URLs,
selected publication times, before/after checksums, refreshed metadata receipts,
Action resolutions, build arguments and exact unchanged reasons. The table
below includes CI-only tools, which are not added to the worker image merely
for inventory completeness. `unknown` is not a currency or safety claim.

| Component | Before | Selected | Selected publication (UTC) | Outcome |
| --- | --- | --- | --- | --- |
| claude | 2.1.322 | 2.1.353 | 2026-12-18T17:39:47.684Z (latest platform) | updated |
| codex | 0.167.2 | 0.179.0 | 2026-12-17T22:51:58Z | updated |
| gemini | 0.68.0 | 0.68.0 | 2026-11-10T21:22:49.277Z | held |
| deepseek | 2.1.322 | 2.1.353 | 2026-12-18T17:39:47.684Z (latest platform) | updated |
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
| rust | 1.99.1 | 1.99.1 | 2026-10-15 (channel date; time unknown) | held |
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
| docker.io/library/ruby | 3.4-trixie@sha256:48ecc7a76bacf6fc0da5f6c7a5b43f96461bac68fa571213a8afcf79c461c7b7 | 3.4-trixie@sha256:91a3d72825fc895c2dc4a3216a5c354e67a6989ae1d009229bb6904d25ac9bf0 | present by 2026-12-20T01:55:50Z | updated |
| docker.io/denoland/deno | bin-2.9.9@sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9 | bin-2.9.9@sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9 | unknown | unknown |
| docker.io/floci/floci | 2.3.0@sha256:e0b292df4dc9559b7b1bf4f51bdda4bb8e269276236438cd03cae661260ea8a9 | 2.3.0@sha256:e0b292df4dc9559b7b1bf4f51bdda4bb8e269276236438cd03cae661260ea8a9 | unknown | unknown |
| sudo | 1.9.16p2-3+deb13u5 | 1.9.16p2-3+deb13u5 | unknown | unknown |
| playwright-mcp | 0.0.75 | 0.0.75 | unknown | blocked |
| zizmor | 1.29.0 | 1.33.1 | 2026-11-22T22:36:57Z | updated |
| TruffleHog | 3.97.0 | 3.100.2 | 2026-12-17T15:52:12Z | updated |
| Trivy | 0.70.0 (Action default) | 0.77.0 | 2026-12-01T10:54:41Z | updated |
| cargo-audit | 0.22.2 | 0.23.0 | 2026-11-10T13:59:23Z | updated |
| cargo-edit | 0.13.14 | 0.13.14 | 2026-10-21T21:59:24Z | current-release |
| Checkov | 3.3.29 | 3.3.29 | 2026-10-13T11:40:02.495789Z | unknown |
| CodeQL | 2.27.7 | 2.27.7 | 2026-12-14T17:56:13Z | current-release |
| cargo-llvm-cov | floating action input | 0.9.4 | 2026-12-06T14:09:12Z | updated |

### Explicit holds and unknowns

- Claude/DeepSeek: the official platform-specific npm packages contain actual
  Linux native ELF payloads. Both tarballs were checked against npm SHA-512
  integrity; their raw binary SHA-256 values now pin the unchanged direct
  native installers. AMD64 and ARM64 packages were published on 18 December,
  17:39:47 and 17:39:05 UTC respectively, both past 24 hours. Fresh native CI
  builds verified that the direct native downloads match those payload hashes
  on both architectures. The native manifest host remains inaccessible
  locally; byte identity was established independently rather than selecting
  a version from an npm alias alone.
- Gemini: retain 0.68.0 pending upgrade qualification. Both the baseline and
  candidate fail the worker no-MCP protocol; see the real observations below.
- Rust: retain 1.99.1 for the compatibility evidence below, rather than suppress
  warnings or overwrite other repositories' toolchain policies.
- Semgrep: 1.190.0 wheels are published, non-yanked and old enough. OCI metadata
  returns HTTP 403, so the wheel and both CI image references stay coupled at
  1.182.1. Checkov similarly retains its complete 3.3.29 image reference: PyPI
  advertises 3.4.15, but its matching image cannot be verified.
- Floci: GitHub reports 2.7.0, published 15 December, with standalone native
  asset digests. Its OCI index and the identity of `/app/application` inside
  that image remain unverified. A standalone asset is not assumed to match
  the image payload: both the 2.3.0 image and its native hashes remain together.
- AWS CLI: the upstream v2 changelog commit `1fd455a310c7` names 2.44.5
  (18 December, 22:11 UTC). The actual distribution host returns HTTP 403;
  binary publication, signature and checksums are unknown. AWS Emulator's
  official LTS `versions.json` and package host also return HTTP 403; retain
  its version, package revision and both checksums.
- Ruby 3.4-trixie: the immutable Docker Official Images metadata snapshot
  `03f0eced2dd8952d662ed464edbaf3be06614a28` records the selected OCI index
  and separate AMD64/ARM64 manifest digests, both with Ruby 3.4.13. The snapshot
  existed by 20 December, 01:55:50 UTC, proving more than 24 hours of age.
  Exact registry publication time is unknown; no advisory exception is used.
  The upstream local package list names a different image ID and is excluded.
- Deno bin-2.9.9: Docker Hub and OCI endpoints return HTTP 403. Retain its
  complete digest reference. Debian's security index
  returns HTTP 403, so sudo's exact `1.9.16p2-3+deb13u5` pin is retained.
- Ruby 3.4.13 is recorded in both platform metadata sections. The base's
  bash, coreutils, git, curl, ca-certificates and Python package versions, and
  the browser apt dependency inventory, remain unknown without a built/pulled
  image. Host packages are not substituted for image evidence.

## CI and worker parity

There are 16 committed `.yml` workflows, enumerated in the JSON record. The
inventory includes their scripts, fallback Action catalogue and generated
workflow templates. The table records selections and regression coverage. The build section
separately records observed checkpoint CI results and provider versions; it
does not qualify the later Ruby digest or the unmerged browser remediation.

| Tool | Worker selection | CI / generated selection | Evidence / deliberate difference |
| --- | --- | --- | --- |
| Node | 24.24.0 | Local `.node-version`; generated patched fleet pin | Existing #6015/#6016 assertions and advisory floor preserved |
| Deno | bin-2.9.9, digest unchanged | Local `.deno-version`; generated exact manifest version | Floating generated `v2.x` retired; positive and negative drift checks |
| npm | 12.2.3, noarch SHA-256 | Local shared installer; generated manifest version and checksum | `ci_npm_parity_6017_test.ts`, real installer tests |
| ShellCheck | 0.12.0, both architecture hashes | Local AMD64 hash; generated verified AMD64 installer | Generated scan tests used host 0.11.0; 0.12.0 download was forbidden; publication gate recognises the shared body and enforces its version |
| actionlint | 1.7.12 | Same local AMD64 archive | Existing CI/container parity checks |
| PowerShell | 7.7.1 | Linux test jobs use the shared fragment | Existing pwsh drift tests; no silent runner-provided version or new OS matrix |
| markdownlint-cli2 | 0.25.0 | Local exact npm install; generated manifest pin | Existing parity test and manifest-derived template |
| cspell | 10.7.0 | No committed VibeCoder workflow installs it | Conditional local spelling tool for monitored repositories; no CI match claimed |
| Gitleaks | 8.30.1 | Local and generated verified AMD64 CLI | Generated licensed-action path retired; full-range and merged-result scans tested with real Gitleaks |
| Semgrep | 1.182.1 wheel | 1.182.1 digest-pinned image | Different artefacts, same version; joint hold pending OCI evidence |
| Rust | 1.99.1 with Clippy/rustfmt | Local manifest reader and runtime assertions; generated explicit default | Existing repository MSRV/toolchain matrices are not overwritten |
| cargo-deny | 0.22.3 | No VibeCoder CI invocation | Retained as a fleet quality tool; no local workflow match claimed |
| Checkov | No wheel installed; local gate uses the pinned image if available | Same 3.3.29 tag and OCI index | Complete reference unchanged in both consumers |
| AWS CLI / Emulator | 2.40.3 / 1.0.385 LTS | Shared manifest installers in aws-emulator.yml | Version, revision and checksums stay single-source |
| cargo-audit / cargo-edit | Not installed | 0.23.0 / 0.13.14 | CI-only, `cargo install --locked`; local/template parity tests |
| cargo-llvm-cov | Not installed | Generated exact 0.9.4 instead of floating | MSRV 1.87, compatible with retained Rust; fresh CI execution pending |
| zizmor / TruffleHog / Trivy | Not installed | 1.33.1 / 3.100.2 / 0.77.0 | First two archives match GitHub asset digests; Trivy input and runtime assertion are explicit |
| CodeQL | Not installed | Action 4.39.7 selects CLI/bundle 2.27.7 | Pinned Action defaults.json and official CLI/bundle releases agree |
| Shared Actions | Fallback catalogue | Same shared local workflow SHAs | Every recorded tag re-resolved; taiki-e/install-action moves to eligible v2.91.5 |

The generated ShellCheck scan retains the named shell files and executable
extensionless scripts, skips `.git`, Go files and `mvnw`, and propagates lint
failure. Its complete script and severity have one owner in
`worker/deno/lib/shellcheck_template.ts`; the publication gate recognises that
body, enforces its declared CLI version, and retains changed-file checks.
Edited scripts use the existing explicit delegation path. Gitleaks' prompt example and deterministic template parse to the
same YAML; both read no licence or provider credential.

## Real compatibility observations

- Claude / DeepSeek 2.1.353: the actual ARM64 native executable completed
  five loopback protocol runs using the registered provider argument and
  environment builders. Fable/Opus/Sonnet/Haiku resolved to
  claude-fable-5-2 / claude-opus-5-5 / claude-sonnet-5-5 / claude-haiku-5-5.
  DeepSeek preserved deepseek-v4 and authenticated with its selected bearer;
  the fixture refused an Anthropic API-key header on that request. Each run
  exited 0 with `fixture-native-ok`, 10 input tokens and 4 output tokens.
  The two saved recordings retain parser coverage and normalise only working
  directories, session IDs and message UUIDs. Separate real configuration
  controls seeded an ambient SessionStart hook and MCP process: neither
  started with worker isolation enabled; both started when only that setting
  was disabled, for both providers. The MCP marker proves startup, not MCP
  protocol fidelity. No live account was contacted.
- Graft 0.31.0: downloaded tarball SHA-512 matches npm and SHA-256 matches the
  manifest. Installation keeps `--ignore-scripts`. The real
  `container/verify-graft.sh` succeeds on Linux ARM64 / Node 24.24.0. The real
  `collectGraftContext` production path returns `status: ok`, 2 nodes, 0 call
  edges and the expected TypeScript source. The smoke helper is an image-hash
  input, so changing it invalidates the image identity.
- Codex 0.179.0: the integrity-verified ARM64 npm distribution reports the
  selected CLI version. With private HOME/CODEX_HOME and a synthetic key, a
  loopback Responses server supplied an `exec_command` call. The CLI executed
  `printf fixture-tool-ok`, returned its output in the second request and
  completed successfully using the worker's argument builder, including hooks. The recorded stream covers tool output versus final
  answer and aggregated token usage. `codex-code-mode-host --help` exits 0;
  the complete standalone gRPC protocol is not verified.
- Gemini: both 0.68.0 and 0.74.1 tarballs pass npm integrity and SHA-256
  checks. The candidate completes a reduced-argv loopback exchange, but both
  versions reject the actual no-MCP worker argv before the first request:
  `Invalid policy rule: mcpName is required if specified (cannot be empty)`.
  Both also skip worker-owned system settings because the parent is not
  root-owned. This is pre-existing adapter behaviour, not a demonstrated
  upgrade regression. Omitting the allow-list in the candidate probe started
  an unselected user MCP server, so that workaround is rejected. The baseline
  pin and adapter remain; their protocol qualification is unresolved. The
  candidate recording protects parsing only. Completing the adapter's no-MCP
  and per-run containment qualification remains part of #6017.
- Credential containment and provider selection retain their existing
  regression suites; no live credential or authentication service is used for
  those tests.

### Rust hold reproduced against current fleet checkouts

| Checkout | Revision | Rust 1.99.1 Clippy | Rust 1.100.1 Clippy | rustfmt, both |
| --- | --- | --- | --- | --- |
| NEAT-AI-Discovery | `a0ac7a87b9744ef9fef26d9788d8519208f69901` | exit 0 | exit 101: map_unwrap_or, redundant_clone, needless_bool | exit 0 |
| NEAT-AI-Lamarck | `33205fbf41b39ac003670c0eed606d48a702b217` | exit 0 | exit 101: needless_range_loop, bench_support.rs:49 | exit 0 |

The actual gate commands were `cargo clippy -q --all-targets --all-features --
-D warnings` (Discovery) and `cargo clippy --workspace --all-targets
--all-features -- -D warnings -D clippy::filter_next -D clippy::collapsible_if`
(Lamarck). Both used `cargo fmt --all -- --check`. Rust 1.100.1, Clippy and
rustfmt archives were checked against the official channel SHA-256 values and
installed into a private prefix. No source changes are committed or pushed to a fleet repository.
These checkouts are not declared dependencies of VibeCoder, so this task has no
cross-repository write authority to fix their new compiler warnings.

## Build and delivery boundary

The resumed workspace had 494 GiB free. Docker and Podman are absent, including
both managed Docker sockets. No local build was possible.

[Container CI run 50737723570](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50737723570)
uses checkpoint `047068871068c4b1993bc2c1430dc81eff9adb86`, with the current
selected runtime versions/checksums and refreshed Ruby base. All five jobs
passed: change detection, default AMD64, default ARM64 and both native
provider builds.
Manifest notes and fixture assertions were corrected subsequently, so this is
checkpoint build evidence, not final-head release qualification. The uploaded
provider reports were retrieved. The GitHub results-receiver log host returned
Forbidden on the earlier run, so detailed common-tool logs were not retrieved.
The IDs below identify image configurations, not published OCI index digests.

| Architecture | All-provider image configuration ID | Reported provider versions |
| --- | --- | --- |
| AMD64 | `sha256:c2f822b5b4c211fd061151cdd2f7006b163eebe921718557e3723674bd24c7b7` | Claude/DeepSeek 2.1.353; Codex 0.179.0; Gemini 0.68.0 |
| ARM64 | `sha256:4f4f26575d21c95fe79fad82c7e976fe7a042345ae2dc75bd7e8f9944ad70c58` | Claude/DeepSeek 2.1.353; Codex 0.179.0; Gemini 0.68.0 |

Earlier runs 50734749852 and 50736644439 passed all five jobs. The latter
qualified the refreshed Ruby base with the previous provider pins. Their
superseded image IDs remain in the JSON receipts.

The native provider jobs build the complete provider set with
`--pull --no-cache`, verify its stamp and provider versions without a network,
and run the Codex host help. Existing default-image jobs verify common tools
and isolation. This covers the default set and four-provider coexistence,
rather than a separate build for every non-empty subset. Cache invalidation
also retains the existing image-identity regression tests; a deliberately
seeded stale Docker layer was not exercised. Final-head required CI and browser
parity after #6046 remain unverified. No image was published and no live fleet
rollout was observed.

## New-module security review

`worker/deno/lib/shellcheck_template.ts` was read for the sweep ledger's threat
shapes. It emits a fixed script and compares complete workflow bodies; the
module performs no IO, spawns no process and reads no environment. The caller
bounds workflow input before comparison; normalisation is linear string work.
The emitted Bash quotes file names, removes its own temporary listing on exit
and propagates `find`, read and ShellCheck failures. It downloads nothing and
adds no credential scope. Modified scan bodies use the publication gate's
existing delegation path. No new finding was identified in this module.

## Local validation

The resumed run repeated `./quality.sh < /dev/null`: **passed with skipped
checks** after correcting the new fixture README's formatting. Its final
unit stage took 583.5 seconds; lint, type checking, formatting,
Semgrep, Gitleaks, workflow hygiene, completeness, Markdown and Mermaid passed.
Config integration and Checkov were skipped for the existing stated reasons.
The ShellCheck regression was observed failing on the checkpointed shared-scan
implementation, then passed after the runtime-pin fix. A detached-main
reproduction using the actual new generated workflow and unchanged base
version-probe double also failed: main accepted worker 9.9.9 against declared
1.2.3. Head refuses that mismatch and accepts 1.2.3. The 227-test ShellCheck
suite, 186-test container suite and 232-test native-provider/adapter suite
passed; the final full gate includes the conflicting-selection assertion.
The two provider-installer suites also passed all 22 tests in a direct targeted
run. An invocation of the integration task ignored its file arguments and
started the full integration list; that owned process group was stopped. The
full integration suite is not recorded as passed. Three existing fixtures now report
the generated CLI's version, retaining their script, symlink and merge-scope
assertions. Missing, malformed and conflicting pins fail closed.

The host still supplies ShellCheck 0.11.0. The canonical 0.12.0 archive GET
returned HTTP 403, and `/usr/local/bin` is root-owned and not writable by this
account. The repository's guarded script publication requires 0.12.0. No
manual push or version-check bypass was attempted.

The actual CloudFormation reference command ran through `aws-emulator-run` as
`agent`: 22 assertions passed across 10 property-checked resources, including
SSM and deletion error cases. Its documented EC2 `MetadataOptions` limitation
reproduced and remains **unsupported**, not a security pass.

Earlier checkpoint validation (recorded before this resume):

`./quality.sh < /dev/null` passed with skipped checks. Both the parallel and
serial unit passes, lint, type checking, formatting, Semgrep, Gitleaks, workflow
hygiene, completeness and documentation checks passed. Config integration was
skipped because no worker config is present; Checkov was skipped because its
pinned executable/image and a container runtime are absent. The manifest gate
passed 945 tests with one ignored test. A focused 370-test pass verified the
workflow-context, hardening, audit and inventory integrations after repair.
These results do not replace fresh CI/image execution or the Gemini protocol
qualification gap above.
