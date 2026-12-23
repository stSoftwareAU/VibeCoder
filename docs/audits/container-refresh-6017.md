# Container and CI refresh — Issue #6017

This record compares the refreshed branch with `main@684ce0443fd4`.
Authoritative release metadata for every row was re-queried on 23 December 2026
at 02:05 UTC. Routine releases clear the 24-hour floor at that time. One advisory
exemption is used: `sudo` (DSA-6727-1).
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
- #6066 delivered the browser remediation for #6046 (CVE-2026-155242). Main's
  Playwright, MCP, Chromium, headless-shell and FFmpeg pins, seed and lock files
  and CI changes are merged here unchanged.
- #6068 delivered the Codex 0.179.0 pin and #6106 the Claude 2.1.354 pin; they
  are merged without duplication. #6081 (#6067) removed Floci from the image, so it has
  no selected version here.

## Complete selection inventory

The [JSON record](container-refresh-6017.json) contains the upstream URLs,
selected publication times, before/after checksums, refreshed metadata receipts,
Action resolutions, build arguments and exact unchanged reasons. The table
below includes CI-only tools, which are not added to the worker image merely
for inventory completeness. `unknown` is not a currency or safety claim.

| Component | Before | Selected | Selected publication (UTC) | Outcome |
| --- | --- | --- | --- | --- |
| claude | 2.1.322 | 2.1.354 | 2026-12-21T18:22:09.818Z (latest platform) | delivered by #6106 |
| codex | 0.167.2 | 0.179.0 | 2026-12-17T22:51:58Z | updated |
| gemini | 0.68.0 | 0.74.1 | 2026-12-17T20:56:09.845Z | updated |
| deepseek | 2.1.322 | 2.1.354 | 2026-12-21T18:22:09.818Z (latest platform) | updated |
| shellcheck | 0.11.0 | 0.11.0 | not re-queried | held (0.12.0 published 2026-12-03T04:47:02Z) |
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
| semgrep | 1.182.1 | 1.190.0 | 2026-12-17T19:22:52.522892Z | updated |
| pyyaml | 6.0.5 | 6.0.5 | 2026-12-15T00:31:17.357270Z | current-release |
| codegraph | 1.6.7 | 1.6.7 | 2026-11-30T15:13:17Z | current-release |
| rtk | 1.4.0 | 1.4.0 | 2026-12-16T08:26:32Z | current-release |
| floci | 2.3.0 | removed | not applicable | removed by #6081 |
| tokeneconomizer | 0.1.0 | 0.1.0 | 2026-10-26T17:03:30Z | current-release |
| aws-cli | 2.40.3 | 2.44.6 | 2026-12-21T19:44:31Z | updated |
| aws-emulator | 1.0.385 | 1.0.1353 | 2026-12-22T00:02:35Z | updated |
| gh | 2.108.0 | 2.108.0 | 2026-12-16T21:45:37Z | current-release |
| pip | 26.3.1 | 26.3.1 | 2026-12-10T06:47:33.919026Z | current-release |
| jq | 1.8.2 | 1.8.2 | 2026-06-20T14:11:27Z | current-release |
| playwright-core | 1.61.0-alpha-1778188671000 | 1.66.1 | 2026-12-17T23:46:01.714Z | delivered by #6066 |
| docker.io/library/ruby | 3.4-trixie@sha256:48ecc7a76bacf6fc0da5f6c7a5b43f96461bac68fa571213a8afcf79c461c7b7 | 3.4-trixie@sha256:91a3d72825fc895c2dc4a3216a5c354e67a6989ae1d009229bb6904d25ac9bf0 | 2026-12-19T22:58:22Z | updated |
| docker.io/denoland/deno | bin-2.9.9@sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9 | bin-2.9.9@sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9 | 2026-12-09T10:48:18.471870Z | current-release |
| docker.io/floci/floci | 2.3.0 | removed | not applicable | removed by #6081 |
| sudo | 1.9.16p2-3+deb13u5 | 1.9.16p2-3+deb13u8 | 2026-12-21T13:55:17Z | security-updated |
| playwright-mcp | 0.0.75 | 0.0.88 | 2026-12-17T23:32:35.159Z | delivered by #6066 |
| zizmor | 1.29.0 | 1.33.1 | 2026-11-22T22:36:57Z | updated |
| TruffleHog | 3.97.0 | 3.100.2 | 2026-12-17T15:52:12Z | updated |
| Trivy | 0.70.0 (Action default) | 0.77.0 | 2026-12-01T10:54:41Z | updated |
| cargo-audit | 0.22.2 | 0.23.0 | 2026-11-10T13:59:23Z | updated |
| cargo-edit | 0.13.14 | 0.13.14 | 2026-10-21T21:59:24Z | current-release |
| Checkov | 3.3.29 | 3.4.15 | 2026-12-13T09:58:51.320924Z | updated |
| CodeQL | 2.27.7 | 2.27.7 | 2026-12-14T17:56:13Z | current-release |
| cargo-llvm-cov | floating action input | 0.9.4 | 2026-12-06T14:09:12Z | updated |

### Newer releases inside the 24-hour window

None of these is named by a published advisory as a fix, so none is exempt.

| Component | Selected | Newer release | Published (UTC) |
| --- | --- | --- | --- |
| Claude / DeepSeek CLI | 2.1.354 | 2.1.355, 2.1.356 | 2026-12-22T05:49Z, 18:42Z |
| Codex | 0.179.0 | 0.180.0 | 2026-12-23T01:47Z |
| Deno | 2.9.9 | 2.9.10 | 2026-12-22T15:00Z |
| AWS CLI | 2.44.6 | 2.44.7 | 2026-12-22T19:41Z |
| AWS Emulator | 1.0.1353 | 1.0.1354 to 1.0.1364 | from 2026-12-22T02:13Z |
| TruffleHog | 3.100.2 | 3.101.0 | 2026-12-22T21:22Z |
| taiki-e/install-action | v2.91.6 | v2.91.7 | 2026-12-22T22:08Z |

### Explicit holds and unknowns

- Claude/DeepSeek: both official Linux npm packages were downloaded and matched
  their npm SHA-512 integrity. Their raw binary SHA-256 values equal the native
  release manifest's and are the pins.
- Gemini: raised to 0.74.1 after fixing the adapter defect that blocked it; see
  the observations below.
- sudo: Debian DSA-6727-1 lists the earlier `deb13u5` pin as vulnerable and
  `deb13u8` as the fix for trixie, so the 24-hour window does not apply. The
  package was about 12 hours old when selected. Its changelog calls it the first
  version to reach the archive with the fixes.
- Rust: retain 1.99.1 for the compatibility evidence below, rather than suppress
  warnings or overwrite other repositories' toolchain policies.
- ShellCheck: retain 0.11.0. 0.12.0 fails untouched scripts in other fleet
  repositories; see the ShellCheck hold below.
- Semgrep and Checkov: host-side verification resolved the earlier worker-egress
  failures. Semgrep 1.190.0's non-yanked Linux wheels were downloaded and matched
  to their PyPI hashes. Its OCI index and both platform manifests were verified,
  then all CI/local references moved together. Checkov 3.4.15's OCI index and
  both platform manifests were likewise verified. Exact receipts are in JSON.
- Floci: removed by #6081 for CVE-2026-156316 and CVE-2026-156317. The manifest
  refuses to pin it again.
- AWS CLI: both 2.44.6 Linux archives were downloaded from the official host and
  hashed. Their signatures were not checked. The shared installer verifies the
  archive and the installed version.
- AWS Emulator: resolved. The earlier HTTP 403 came from the wrong metadata
  path; the user guide names `LTS/versions.json`. Upstream publishes several LTS
  builds a day and fixes security faults only in the latest, so this pin ages
  quickly. Both packages carry a good AWS signature from the key fingerprint the
  user guide states.
- Ruby 3.4-trixie: the tag still resolves to the selected index on Docker Hub.
  Both platform manifests report Ruby 3.4.13.
- Deno bin-2.9.9: the host verified the existing OCI index and both platform
  manifests; Docker Hub records publication on 9 December, 10:48:18 UTC. No
  change is needed.
- OS packages: read from the SPDX attestations Docker publishes with the pinned
  Ruby index (593 packages on AMD64, 591 on ARM64). Both platforms have bash
  5.2.37-2+b10, coreutils 9.7-3, git 1:2.47.3-0+deb13u1, curl 8.14.1-2+deb13u7,
  ca-certificates 20250419+deb13u1 and python3.13 3.13.5-2+deb13u5. The build then
  adds `sudo` at its exact pin and Chromium's runtime libraries through apt.
  The `provider-variants` jobs of [run 51234240236](https://github.com/stSoftwareAU/VibeCoder/actions/runs/51234240236) uploaded each
  finished image's full `dpkg` list (526 packages on AMD64, 522 on ARM64). Both have
  sudo 1.9.16p2-3+deb13u8, libnss3 2:3.110-1+deb13u5,
  libgbm1 25.0.7-2+deb13u1 and xvfb 2:21.1.16-1.3+deb13u4.

## CI and worker parity

There are 16 committed `.yml` workflows, enumerated in the JSON record. The
inventory includes their scripts, fallback Action catalogue and generated
workflow templates. The table records selections and regression coverage. The build section
separately records observed checkpoint CI results and provider versions; it
does not qualify the later Gemini, sudo or browser changes.

| Tool | Worker selection | CI / generated selection | Evidence / deliberate difference |
| --- | --- | --- | --- |
| Node | 24.24.0 | Local `.node-version`; generated patched fleet pin | Existing #6015/#6016 assertions and advisory floor preserved |
| Deno | bin-2.9.9, digest unchanged | Local `.deno-version`; generated exact manifest version | Floating generated `v2.x` retired; positive and negative drift checks |
| npm | 12.2.3, noarch SHA-256 | Local shared installer; generated manifest version and checksum | `ci_npm_parity_6017_test.ts`, real installer tests |
| ShellCheck | 0.11.0 (held), both architecture hashes | Local AMD64 hash; generated verified AMD64 installer | Generated scan tests used host 0.11.0; publication gate recognises the shared body and enforces its version |
| actionlint | 1.7.12 | Same local AMD64 archive | Existing CI/container parity checks |
| PowerShell | 7.7.1 | Linux test jobs use the shared fragment | Existing pwsh drift tests; no silent runner-provided version or new OS matrix |
| markdownlint-cli2 | 0.25.0 | Local exact npm install; generated manifest pin | Existing parity test and manifest-derived template |
| cspell | 10.7.0 | No committed VibeCoder workflow installs it | Conditional local spelling tool for monitored repositories; no CI match claimed |
| Gitleaks | 8.30.1 | Local and generated verified AMD64 CLI | Generated licensed-action path retired; full-range and merged-result scans tested with real Gitleaks |
| Semgrep | 1.190.0 wheel | 1.190.0 digest-pinned image | Different artefacts, same version |
| Rust | 1.99.1 with Clippy/rustfmt | Local manifest reader and runtime assertions; generated explicit default | Existing repository MSRV/toolchain matrices are not overwritten |
| cargo-deny | 0.22.3 | No VibeCoder CI invocation | Retained as a fleet quality tool; no local workflow match claimed |
| Checkov | No wheel installed; local gate uses the pinned image if available | Same 3.4.15 tag and OCI index | Complete reference moves together in both consumers |
| AWS CLI / Emulator | 2.44.6 / 1.0.1353 LTS | Shared manifest installers in aws-emulator.yml | Version, revision and checksums stay single-source |
| cargo-audit / cargo-edit | Not installed | 0.23.0 / 0.13.14 | CI-only, `cargo install --locked`; local/template parity tests |
| cargo-llvm-cov | Not installed | Generated exact 0.9.4 instead of floating | MSRV 1.87, compatible with retained Rust; fresh CI execution pending |
| zizmor / TruffleHog / Trivy | Not installed | 1.33.1 / 3.100.2 / 0.77.0 | First two archives match GitHub asset digests; Trivy input and runtime assertion are explicit |
| CodeQL | Not installed | Action 4.39.7 selects CLI/bundle 2.27.7 | Pinned Action defaults.json and official CLI/bundle releases agree |
| Shared Actions | Fallback catalogue | Same shared local workflow SHAs | Every recorded tag re-resolved; taiki-e/install-action moves to eligible v2.91.6 |

The generated ShellCheck scan retains the named shell files and executable
extensionless scripts, skips `.git`, Go files and `mvnw`, and propagates lint
failure. Its complete script and severity have one owner in
`worker/deno/lib/shellcheck_template.ts`; the publication gate recognises that
body, enforces its declared CLI version, and retains changed-file checks.
Edited scripts use the existing explicit delegation path. Gitleaks' prompt example and deterministic template parse to the
same YAML; both read no licence or provider credential.

## Real compatibility observations

- DeepSeek / Claude 2.1.354: the pinned ARM64 binary completed five loopback runs
  on Linux through the worker's own argument and environment builders. DeepSeek
  kept `deepseek-v4` and sent only its own bearer. The Claude aliases resolved to
  claude-fable-5-2, claude-opus-5-6, claude-sonnet-5-6 and claude-haiku-5-5.
- AWS Emulator 1.0.1353 with AWS CLI 2.44.6: both manifest installers and the
  smoke test passed on Linux ARM64. The CloudFormation reference test first
  failed, because this build rejects the invented AMI ID the test supplied. It
  now also serves Canonical's public AMI parameter and applies
  `MetadataOptions`. The test therefore deploys the template unchanged, and the
  old `VerificationHost` exemption is removed: 30 assertions pass and all 11
  resources are property-checked, on ARM64 locally and AMD64 in CI.
- Claude / DeepSeek 2.1.353: the actual ARM64 native executable completed
  five loopback protocol runs using the registered provider argument and
  environment builders. Fable/Opus/Sonnet/Haiku resolved to
  claude-fable-5-2 / claude-opus-5-5 / claude-sonnet-5-5 / claude-haiku-5-5.
  DeepSeek preserved deepseek-v4 and authenticated with its selected bearer;
  the fixture refused an Anthropic API-key header on that request. Each run
  exited 0 with `fixture-native-ok`, 10 input tokens and 4 output tokens.
  The two saved recordings retain parser coverage and normalise only working
  directories, session IDs and message UUIDs. No live account was contacted.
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
- Gemini: both 0.68.0 and 0.74.1 reject the empty MCP allow-list the worker sent
  (`mcpName is required if specified`) and skip a system settings file that root
  does not own, so tool denials were never applied. The adapter now passes
  denials as an `--admin-policy` file, MCP servers through a private
  `GEMINI_CLI_HOME`, and one random server name when a run has no MCP servers.
  `.github/scripts/gemini-containment-smoke.ts` drives the real CLI through that
  adapter against a loopback server. Both versions passed on macOS ARM64, and
  0.74.1 also passed on Linux ARM64 in an existing worker image: an
  allowed control call ran, denied tools and command prefixes did not, no
  unselected user or repository MCP server started, the selected one did, and
  sessions resumed with and without MCP. CI's run inside the new image
  passed on both architectures.
- Credential containment and provider selection retain their existing
  regression suites; no live credential or authentication service is used for
  those tests.

### ShellCheck hold: 0.12.0 fails other fleet repositories

Checked on 23 December with the real 0.11.0 and 0.12.0 binaries at
`--severity=warning` over each default branch's tracked `.sh` and `.bash` files.
Private repositories are counted, not named.

| Checkout | Revision | SC2337 on 0.11.0 | SC2337 on 0.12.0 |
| --- | --- | --- | --- |
| NEAT-AI-Backpropagation | `d91f4f7bba6d11b9e634123300f93bea5ed84fb2` | 0 | 43 |
| NEAT-AI-Discovery | `0c6bc92ccc4c8b7e0c59060aa705e150236570a2` | 0 | 3 |
| NEAT-AI-Examples | `5542c90c2b39d783e15928c4a0fecb39eba30946` | 0 | 1 |
| NEAT-AI-Forests | `3323659fe953271e3810a481d7c9ce098df34e68` | 0 | 1 |
| NEAT-AI-Lamarck | `3b80908a347d9acde697da11eafa62ce9c02286b` | 0 | 5 |
| NEAT-AI-Ockham | `5aa0cca495662b10d1a970cae75e68ee99066885` | 0 | 1 |
| NEAT-AI-Rebase | `9849f70bb693769586d6ab551170415327a13da5` | 0 | 2 |
| NEAT-AI-Refinery | `f545fc127bab93cc7c352f03f3d0e305768db6a6` | 0 | 3 |
| NEAT-AI-core | `75fff32ac5325e67fa64ea82dd19e14845abecdc` | 0 | 6 |
| NEAT-AI-scorer | `58b862742598064fe7000468e71d9df3a65f9cbf` | 0 | 33 |

- 2 private repositories gain SC2337 findings too. A worker would be refused
  over old lines it never touched.
- 6 fleet repositories pin 0.11.0 in their own CI. The pre-push gate needs an
  exact match, so a worker with 0.12.0 could not push any shell change there.

Remaining upgrade work: fix the SC2337 findings, which 0.11.0 also accepts, then
raise the pins in those repositories together with this one.

### Rust hold reproduced against current fleet checkouts

Rechecked on 23 December at each default branch's head: the same Clippy gates
still exit 101 on 1.100.1, for the same lints, at Discovery `0c6bc92ccc4c` and
Lamarck `3b80908a347d`. The table is the earlier two-version comparison.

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

No local build was made: on 23 December the host had 70 GB free with active
workers, too little to stay above its 60 GB floor. CI built the refreshed
container fresh in [run 51234240236](https://github.com/stSoftwareAU/VibeCoder/actions/runs/51234240236)
at `0f00a1a34`; `container/` is unchanged since. The default and all-provider
images passed on AMD64 and ARM64, and the worker's self-check verified 21
toolchains against the manifest on each.

Those images carried ShellCheck 0.12.0. It has since returned to 0.11.0, the only
image input changed after that build, so the IDs above describe that build and not
the merged one. CI on the pull request rebuilds and checks the final pins.

| Architecture | All-provider image configuration ID | Reported provider versions |
| --- | --- | --- |
| AMD64 | `sha256:8201dbd7d1073cfaf5e463bbcd68f1b6f36825d99f246a4982ac1bf57a540996` | Claude/DeepSeek 2.1.354; Codex 0.179.0; Gemini 0.74.1 |
| ARM64 | `sha256:4081491a2b16b61eaeea99cddb5bc893d76848d7b101997a7dab4d389ddc9382` | Claude/DeepSeek 2.1.354; Codex 0.179.0; Gemini 0.74.1 |

An earlier complete run is
[run 50741386251](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50741386251)
at `1e954c547`: the default image and the all-provider image built fresh and
passed on AMD64 and ARM64. It predates the Gemini, `sudo`, Floci and #6066
changes and the later merges from main, so it is **not** evidence for them. Inside the AMD64 image the worker's
self-check verified 22 toolchains against the manifest, including ShellCheck
0.12.0, Semgrep 1.190.0, Node 24.24.0 and Rust 1.99.1.

| Architecture | All-provider image configuration ID | Reported provider versions |
| --- | --- | --- |
| AMD64 | `sha256:6a1d281f153e7d6ec82a07faddcc138656c1ae2d185a74ebc30d9cea13488915` | Claude/DeepSeek 2.1.353; Codex 0.179.0; Gemini 0.68.0 |
| ARM64 | `sha256:f9a4940e1b950b678da5e1488193fd9a9d479ec26f598941acfdff5f7010eb2a` | Claude/DeepSeek 2.1.353; Codex 0.179.0; Gemini 0.68.0 |

The variants jobs now also run that self-check on both architectures.

[Container CI run 50737723570](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50737723570)
is the earlier run. It used checkpoint `047068871068c4b1993bc2c1430dc81eff9adb86`, with the current
selected runtime versions/checksums and refreshed Ruby base. Both native
provider jobs and the default ARM64 job passed; default AMD64 had not finished when it was read.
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
seeded stale Docker layer was not exercised. No image was published and no live fleet
rollout was observed.

## Upgrading ShellCheck from an older image

A branch that raises the ShellCheck pin is worked on inside the previous image.
The publication gate used to refuse its push, because CI's version differed from
the installed one. The gate now accepts the push only when all three hold:

- the installed version is exactly what the running image was built with;
- the branch's own `container/tools.json` pins the version its CI requires;
- the changed scripts pass the installed version.

It then warns that the new version is left to CI, which builds the candidate
image and lints with it before the required check passes. Every other mismatch
is still refused, and nothing is installed into a running worker.

ShellCheck 0.12.0 was tried and is held (see above). Its new SC2337 rule flags
`command | grep -q` under `pipefail`: grep's early exit can fail the pipe
although it matched. It fired 11 times in four of this repository's scripts and
once in `release-tag.yml`, including the check in `loop.sh` that decides
whether a killed container has stopped. All 12 now read from a here-string or
process substitution; no rule was switched off.

An earlier revision of this branch imported `container/tools.json` from
`workflow_definitions.ts`. In container mode only `worker/deno` is staged
(Issue #2081), so every worker command would have failed to load. The template pins now
live in `worker/deno/lib/workflow_tool_pins.ts`, and
`worker_staged_tree_6017_test.ts` checks that they match the manifest and that
the worker loads nothing from outside its own tree.

## New-module security review

`worker/deno/lib/shellcheck_template.ts` was read for the sweep ledger's threat
shapes. It emits a fixed script and compares complete workflow bodies; the
module performs no IO, spawns no process and reads no environment. The caller
bounds workflow input before comparison; normalisation is linear string work.
The emitted Bash quotes file names, removes its own temporary listing on exit
and propagates `find`, read and ShellCheck failures. It downloads nothing and
adds no credential scope. Modified scan bodies use the publication gate's
existing delegation path. No new finding was identified in this module.

`worker/deno/lib/workflow_tool_pins.ts` holds only literal versions and
checksums. It imports nothing, performs no IO and reads no environment. The
checksums reach the emitted workflows' `sha256sum -c` steps, and a drift test
ties every value to the container manifest.

## Local validation

The resumed run repeated `./quality.sh < /dev/null`: **passed with skipped
checks**. Its unit stage took 555.2 seconds; lint, type checking, formatting,
Semgrep, Gitleaks, workflow hygiene, completeness, Markdown and Mermaid passed.
Config integration and Checkov were skipped for the existing stated reasons.
The ShellCheck regression was observed failing on the checkpointed shared-scan
implementation, then passed after the runtime-pin fix. The 227-test ShellCheck
suite and 186-test container suite passed; the final full gate includes the
additional conflicting-selection assertion. Three existing fixtures now report
the generated CLI's version, retaining their script, symlink and merge-scope
assertions. Missing, malformed and conflicting pins fail closed.

Earlier checkpoint validation (recorded before this resume):

`./quality.sh < /dev/null` passed with skipped checks. Both the parallel and
serial unit passes, lint, type checking, formatting, Semgrep, Gitleaks, workflow
hygiene, completeness and documentation checks passed. Config integration was
skipped because no worker config is present; Checkov was skipped because its
pinned executable/image and a container runtime are absent. The manifest gate
passed 945 tests with one ignored test. A focused 370-test pass verified the
workflow-context, hardening, audit and inventory integrations after repair.
These results do not replace fresh CI and image execution.
