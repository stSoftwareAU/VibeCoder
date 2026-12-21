# Chromium bundle verification — issue 6046

Verified on 21 December 2026 against main `684ce0443fd4`. The branch now pins
Chromium/headless shell 161.0.8219.4 (revision 1260) and FFmpeg 1013 on both
architectures, with stable installer 1.66.1 and MCP 0.0.88's exact alpha driver.
Archive verification succeeded on an authorised GitHub-hosted runner. Native
candidate-image execution and publication are recorded separately below.

## Candidate decision

| Package | Browser metadata | Decision |
| --- | --- | --- |
| MCP 0.0.88 | Requires both `playwright` and `playwright-core` at exactly `1.67.0-alpha-2026-12-17` | Exact dependencies verified from the npm registry and package tarball |
| Core `1.67.0-alpha-2026-12-17` | Chromium and headless shell `160.0.8195.19`, revision `1259`; FFmpeg `1013` | Bundled browser rejected: source lacks the fix. MCP retains this exact JavaScript driver, with an explicit verified external executable |
| Core `1.66.1` | Chromium and headless shell `161.0.8219.4`, revision `1260`; FFmpeg `1013` | Selected external browser: fix ancestry, archive integrity/layout and native MCP compatibility verified on both architectures |

The [published CVE record](https://www.cve.org/CVERecord?id=CVE-2026-155242)
names Chromium bug `589815779` and the fixed stable version `159.0.8154.112`.
The corresponding stable-branch
[fix](https://github.com/chromium/chromium/commit/b5abc38941a9a85444cafe277cbcde4d80d82c54)
identifies the original main-branch commit as
[`03192c103d0a56634aa499ab0e0170aa6b82ed28`](https://github.com/chromium/chromium/commit/03192c103d0a56634aa499ab0e0170aa6b82ed28).
That change retains the pending Mojo buffer until background readers release it.

GitHub's Chromium mirror returned these ancestry results:

| Compare original fix to browser tag | Status | Merge base |
| --- | --- | --- |
| [`160.0.8195.19`](https://github.com/chromium/chromium/compare/03192c103d0a56634aa499ab0e0170aa6b82ed28...160.0.8195.19) | `diverged` | `94a14563e62852609a2d09e2b000dd859ae39996` |
| [`161.0.8219.4`](https://github.com/chromium/chromium/compare/03192c103d0a56634aa499ab0e0170aa6b82ed28...161.0.8219.4) | `ahead` | `03192c103d0a56634aa499ab0e0170aa6b82ed28` |

The [160 source](https://github.com/chromium/chromium/blob/160.0.8195.19/storage/browser/blob/mojo_blob_reader.cc)
also still calls `pending_write_->Complete(0)` in `MojoBlobReader::DidRead`'s
error path. The [161 source](https://github.com/chromium/chromium/blob/161.0.8219.4/storage/browser/blob/mojo_blob_reader.cc)
contains the corrected lifetime handling. This confirms the alpha candidate's
source gap rather than inferring safety from its higher major version.

Playwright's [browser roll](https://github.com/microsoft/playwright/pull/44837)
identifies `161.0.8219.4` as revision `1260`, Chromium position `1772400`,
commit `3dacba2955826493d51e29f0f3ef29a9812225af`.
The official [Chrome for Testing catalogue](https://github.com/GoogleChromeLabs/chrome-for-testing/blob/main/data/known-good-versions-with-downloads.json)
lists that version and position for both `linux64` and `linux-arm64`, including
Chrome and headless shell. The downloaded core packages use Chrome for Testing
URLs on **both** architectures; retaining the old ARM64 Playwright archive URL
and layout would be incorrect. Catalogue metadata is not binary verification.

## Bytes actually verified

Each npm tarball was downloaded from its registry `dist.tarball` URL and its
SHA-512 compared with `dist.integrity` before reading `package.json` and, for
core, `browsers.json`. SHA-256 values calculated from those downloaded bytes:

| Artefact | SHA-256 |
| --- | --- |
| `@playwright/mcp@0.0.88` | `65a5a2034dadf3f21950a132027e93d8b88f18237caee0f34eee3d347b09c4a7` |
| `playwright@1.66.1` | `572dae9215ae554dcb8356ca57ca636766ca7968bf0acee666156c06dc2af1c2` |
| `playwright@1.67.0-alpha-2026-12-17` | `63f4d0babb0b7669fb53ff5155dab1557f8ca33bee17bb0478d4771d0bfd8931` |
| `playwright-core@1.67.0-alpha-2026-12-17` | `4cd0cba24275f0d7fbda71e441642005e8f7f0fc937f09ed7bf3d53c5ed899f1` |
| `playwright-core@1.66.1` | `278b23535e0c0047aba3e773dc6733320afcc029d045664ee56b6e0d272ec743` |
| FFmpeg `1013/ffmpeg-linux.zip` | `ee986434d158f74fb5d9c5ff1092026ceedb63f324fe90b5be89460926b7b679` |
| FFmpeg `1013/ffmpeg-linux-arm64.zip` | `457360e803a7d8d5f8f7f5ecf562b2d338f6b4f7f86339d0c31938a451e8878b` |

FFmpeg archives were downloaded through
`https://cdn.playwright.dev/builds/ffmpeg/1013/`. Both contain `ffmpeg-linux`
and `COPYING.LGPLv2.1`. Their lengths were 2,302,701 bytes (AMD64) and
2,037,513 bytes (ARM64). The manifest and Containerfile pin these hashes.

## Official browser archives

The local proxy still returned HTTP 403 for the official Chrome storage redirect.
No egress exception, TLS bypass or mirror was used. The authorised
[Container Build archive job](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50855992609/job/156964966679)
checked out `d648895681b1269f33c9be4f94b03f087b9a0e30`, verified npm SHA-512,
downloaded all six official archives, checked ZIP integrity and executable mode,
and calculated the hashes below. The one-off collection path was retired after
it supplied the pins. The normal Containerfile verifies those hashes before
extracting and checks the package's actual browser versions/revisions against
the manifest. Local retrieval of the complete CI artefact exceeded 180 seconds;
the successful runner job, not a local binary execution, supplies this evidence.

| Archive | Bytes | SHA-256 | Executable layout |
| --- | ---: | --- | --- |
| `chromium_amd64` | 218035902 | `bab3d35844e4db61a3393fef2347fb6c8f41d2e8a5eaafb2aa87e4696684d859` | `chrome-linux64/chrome` |
| `headless_shell_amd64` | 138014538 | `5a72bbd73f9031eaca95a604d8e0c2a88286bf35109f2036928ca28c0152a430` | `chrome-headless-shell-linux64/chrome-headless-shell` |
| `ffmpeg_amd64` | 2302701 | `ee986434d158f74fb5d9c5ff1092026ceedb63f324fe90b5be89460926b7b679` | `ffmpeg-linux` |
| `chromium_arm64` | 210960393 | `bf01cb7c4e50570e919d53017cd5f546c65879fe7c68ff84698ef836b2944174` | `chrome-linux-arm64/chrome` |
| `headless_shell_arm64` | 133992474 | `92677b97e77ff53aea4b4711b03521179adb880d199b90ba0b838e17273ec5e9` | `chrome-headless-shell-linux-arm64/chrome-headless-shell` |
| `ffmpeg_arm64` | 2037513 | `457360e803a7d8d5f8f7f5ecf562b2d338f6b4f7f86339d0c31938a451e8878b` | `ffmpeg-linux` |

The Chromium and shell URLs are under
`https://cdn.playwright.dev/builds/cft/161.0.8219.4/{linux64,linux-arm64}/`;
FFmpeg comes from `https://cdn.playwright.dev/builds/ffmpeg/1013/`.

## Compatibility and execution

Both pinned core packages initially failed under scoped Deno permissions:

```text
NotCapable: Requires all access to "/proc/sys/fs/binfmt_misc/WSLInterop"
```

Their optional WSL detector probes that special proc path with Node
`existsSync`. The preload in `worker/deno/setup/playwright_fs_preload.ts`
handles only `NotCapable` for that exact optional marker as unavailable.
Other paths and other errors are unchanged. No permission was added;
`browserProbeExists` tests accepted, absent, denied and unrelated-error cases.
The real scoped MCP CLI then reported `Version 0.0.88`.

The failed native [run 50863474793](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50863474793)
completed direct navigation and PNG capture with both Chromium and headless
shell on both architectures. It stopped at the old-browser refusal assertion.
Replaying the generated launcher arguments reproduced its earlier failure:
Deno treats a `file://` value of `--config` as a filesystem path, reporting
`Error reading config file` before reaching browser verification. The launcher
configuration now uses `fileURLToPath`; the same local invocation reaches
`MCP_BROWSER_REFUSED: MCP refused unverified Chromium version` for the old
synthetic executable. The smoke assertion includes child stderr and its exit
code so a future earlier failure retains its cause.

The subsequent [run 50870356151](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50870356151)
passed the old-browser refusal and launched MCP with revision 1260 on both
architectures. The probe then expected the heading inside the navigation
response, but this pinned alpha driver writes automatic navigation snapshots to
a file and returns its link. Its explicit `browser_snapshot` tool returns the
snapshot inline when no filename is supplied. The probe now calls that tool and
checks the rendered heading, then requests and verifies the PNG. It also records
the MCP server's reported driver version and explicitly signals shutdown after
closing stdin; EOF alone left the Deno server alive until the probe's deadline.

The latest observed [native run 50875458430](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50875458430)
passed on implementation commit `167695ba639c9ef3fda0a0fc196612511afe9f66`.
Both generated Deno commands require cached dependencies for a baked browser.
Each probe starts with a fresh Deno cache copied from the image seed and runs
under `--network none`. The head additionally refreshes seeded npm registry
metadata on existing volumes and includes the launcher/probe paths in the
image-change filter. Its extended offline probe starts with previous-release
MCP metadata, runs production entrypoint seeding, launches the generated MCP
command, and refuses a genuinely missing dependency. Native execution of this
revised probe remains pending; the image IDs below describe the earlier run.

| Native runner | Observed browser and shell | Observed MCP driver | Result |
| --- | --- | --- | --- |
| [AMD64](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50875458430/job/157033336106) | `161.0.8219.4`, revision `1260` | `1.67.0-alpha-2026-12-17` | Explicit Chromium and default headless-shell navigation/PNG; MCP explicit/default navigation, inline snapshot and PNG; old explicit browser refused; stale PATH/cache entries did not win |
| [ARM64](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50875458430/job/157033335887) | `161.0.8219.4`, revision `1260` | `1.67.0-alpha-2026-12-17` | The same browser/MCP cases passed natively |

The MCP package CLI separately reported `Version 0.0.88`; its server reports
the driver version above. AMD64's existing screenshot probe also captured
11,310 bytes of PNG, and its existing generated-config MCP probe captured
7,641 bytes with 25 tools. The in-image suite passed 345 tests; live containment
passed 16 tests with 49 steps. The Podman build passed. ARM64's existing Node,
npm and Gemini checks passed too.

These are the tested Docker image IDs (configuration digests), **not published
registry manifest digests**:

| Architecture | Candidate image ID |
| --- | --- |
| AMD64 | `sha256:fab665e5f4bf2c1b0b651d35118bd25b79121332cc437968b6233006f6a54746` |
| ARM64 | `sha256:f964f8cf4ff9efa47fdbd91fb61e55582ec2246a0b050b6d5a8d1cf18244cb07` |

## Installation and cache map

| Surface | Current path or behaviour |
| --- | --- |
| Image browser | `container/Containerfile` downloads and checks browser zips, then links `CHROMIUM_PATH` |
| Pins | `container/tools.json`; shared constants in `worker/deno/setup/playwright_bundle.ts`, re-exported by screenshot setup |
| MCP launch | `generateMcpConfig` invokes the browser-verifying launcher; per-run config remains in `agent_mcp_config.ts` |
| Offline npm graph | `container/deno-seed/{deno.json,deno.lock,seed.ts}`; entrypoint copies missing payloads and atomically refreshes seeded registry metadata in the durable cache |
| Offline launch | Both generated Deno commands pass `--cached-only` for a baked browser; host dependency resolution remains available |
| Image identity | `worker/deno/lib/container_image_hash.ts` now includes the three seed files |
| CI browser execution | Both native image jobs invoke `.github/scripts/browser-security-smoke.sh`; existing AMD64 probes remain |
| Audit cache | `.github/workflows/dependency-audit.yml` now keys on both lockfiles and runner architecture under `deno-browser-v2` |
| Managed workflows | No Playwright/Chromium install found in `workflow_definitions.ts`, `setup/workflow_sync.ts` or `lib/idle_task_templates/` |
| Existing browser validators | `worker/deno/lib/container_manifest.ts`; existing tests in `worker/deno/tests/container_manifest_test.ts` and `setup_screenshot_test.ts` |

## Fleet CI review

GitHub indexed-code searches for Playwright, Chromium, Chrome, Puppeteer,
pa11y, headless, Selenium and Cypress in organisation workflows identified the
paths below on 21 December 2026. Each search returned
`incomplete_results: false`; Selenium and Cypress returned no hits. Default-branch
workflow contents were then read through the API. This is an indexed-source
review, not a runtime inventory or proof of coverage outside GitHub's index.

| Repository and workflow | Observed selection and remediation |
| --- | --- |
| [AutoTrader quality](https://github.com/stSoftwareAU/GRQ-AutoTrader/blob/Develop/.github/workflows/quality.yml) | PWA job installs headless shell using Playwright `1.60.0`; cache names that version. Existing remediation is [AutoTrader #9282](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/9282), verified open |
| [AutoTrader cache warm](https://github.com/stSoftwareAU/GRQ-AutoTrader/blob/Develop/.github/workflows/cache-warm.yml) | Chromium search hit is cleanup of `/usr/local/share/chromium`, not a Playwright install |
| [GRQ-validation a11y](https://github.com/stSoftwareAU/GRQ-validation/blob/main/.github/workflows/a11y.yml) | Selects runner Chrome/Chromium from PATH for pa11y without an effective version floor; [remediation target](#grq-validation-remediation-target) |
| [GRQ-FX-validation accessibility](https://github.com/stSoftwareAU/GRQ-FX-validation/blob/Develop/.github/workflows/accessibility.yml) | Installs `pa11y-ci@3.1.0`; browser is transitive and no effective version is asserted; [remediation target](#grq-fx-validation-remediation-target) |
| [NEAT-AI-Explore a11y](https://github.com/stSoftwareAU/NEAT-AI-Explore/blob/Develop/.github/workflows/a11y.yml) | Installs system Chrome from Google's apt repository and selects `/usr/bin/google-chrome-stable`; no effective browser version is asserted; [remediation target](#neat-ai-explore-remediation-target) |

The three accessibility workflows need the repository-specific remediations
below. Their current binary versions were not measured; a missing version guard
alone does not establish that their current runner is vulnerable. No
cross-repository branch or issue was written: these repositories are not declared
dependencies of this checkout, and this run's writes are confined to VibeCoder.
The browser work
remains independent of the routine refresh [VibeCoder #6017](https://github.com/stSoftwareAU/VibeCoder/issues/6017),
whose current scope explicitly assigns browser remediation to #6046.

Readback on 21 December 2026 at 19:50 UTC confirmed the following source
blobs through GitHub's contents API. These immutable links distinguish the
reviewed code from a branch that may subsequently move:

| Repository | Reviewed workflow | Blob SHA |
| --- | --- | --- |
| GRQ-validation | [a11y.yml at ab0ab28d](https://github.com/stSoftwareAU/GRQ-validation/blob/ab0ab28d3af916df31fd5a1b5d07ccd054b93ced/.github/workflows/a11y.yml) | `9e877480c3fd8fe9d63488bfd0101f0f2bbfb941` |
| GRQ-FX-validation | [accessibility.yml at 8f3306ef](https://github.com/stSoftwareAU/GRQ-FX-validation/blob/8f3306efb9bd035192e37621120450256db17c66/.github/workflows/accessibility.yml) | `2d171b8ee754b7de8f2ed8c30a6e80f24778d6e8` |
| NEAT-AI-Explore | [a11y.yml at 82f33408](https://github.com/stSoftwareAU/NEAT-AI-Explore/blob/82f334086b2e1627f0cfab2e0173222393eb5f81/.github/workflows/a11y.yml) | `5f1df40626f525f9bf2330f8790f4111e83001fe` |

AutoTrader's existing
[coordination receipt](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/9282#issuecomment-7921386540)
records the same stable installer `1.66.1`, browser/shell `161.0.8219.4`,
revision `1260`, and Chromium source
`3dacba2955826493d51e29f0f3ef29a9812225af`. It preserves Ubuntu 24.04 and
independent delivery. Its
[work in progress](https://github.com/stSoftwareAU/GRQ-AutoTrader/tree/1ea45236bc871695e3f3793be834de40a27c60da)
is linked to #9282; no matching PR was returned by the organisation's CVE
PR search at readback. The receipt's local download refusal remains a
limitation of that run, rather than evidence that its PWA suite passed.

No applicable open browser remediation issue or PR was found for the three
accessibility repositories. Their targets below remain unimplemented routing
records. The fleet criterion therefore remains incomplete; the AutoTrader
receipt closes the coordination-evidence gap only. No new follow-up issue was
filed in this completion pass.

### GRQ-validation remediation target

Owner: `stSoftwareAU/GRQ-validation`, `.github/workflows/a11y.yml`, currently
`ab0ab28d3af916df31fd5a1b5d07ccd054b93ced`. Replace the unchecked PATH selection
with an integrity-verified patched browser or verify the selected system
browser against an ancestry-verified fixed release before exporting
`PUPPETEER_EXECUTABLE_PATH`. Run the existing pa11y dashboard check against that
executable; test an unsafe selected version and an accepted patched control.
No matching open issue was returned by the current issue list or browser search.

### GRQ-FX-validation remediation target

Owner: `stSoftwareAU/GRQ-FX-validation`,
`.github/workflows/accessibility.yml`, currently
`8f3306efb9bd035192e37621120450256db17c66`. Resolve the browser pa11y actually
launches, select an integrity-verified patched executable explicitly and assert
its version before running the existing accessibility scan. Cover stale
Puppeteer cache selection and an unsafe-version refusal with a patched control.
The repository's current open issue list is empty.

### NEAT-AI-Explore remediation target

Owner: `stSoftwareAU/NEAT-AI-Explore`, `.github/workflows/a11y.yml`, currently
`82f334086b2e1627f0cfab2e0173222393eb5f81`. Assert the installed system Chrome's
effective version and verified fix ancestry before pa11y uses
`PUPPETEER_EXECUTABLE_PATH`; an apt install alone does not record those facts.
Keep its existing served-docs scan and add unsafe-version refusal with a patched
control. No applicable open browser issue was returned.

These targets are ready routing records under `docs/ISSUE-ROUTING.md`, not
claims of changes in those repositories. AutoTrader's existing #9282 remains
the single PWA remediation and needs no competing fix here.

## Delivery status

- [x] Verify npm package integrity and original-fix ancestry.
- [x] Verify Chromium, shell and FFmpeg archives/layouts for both architectures.
- [x] Update exact pins, installer, independent driver graph and seed locks.
- [x] Add version/revision/checksum and workflow regressions; preserve cache fixes.
- [x] Observe patched native AMD64 and ARM64 browser/MCP probe results.
- [ ] Record the standard release's publication status and image digests.
- [ ] Link additional owning-repository browser remediations beyond AutoTrader.

Publication status: **not published**; registry digests: **none**. The committed
release workflow, `.github/workflows/release-tag.yml`, creates a source tag,
attests a tool-version manifest and publishes that manifest. It does not publish
OCI images. The launcher builds content-derived images locally
(`worker/deno/lib/container_launch.ts`). No approved OCI publication target or
credentials were supplied. Publication after approval remains external to this
run; later fleet rollout is separate and has not been checked.

Live release readback on 21 December 2026 at 19:50 UTC found
[source release 2.20.9](https://github.com/stSoftwareAU/VibeCoder/releases/tag/2.20.9),
published at `2026-12-21T02:16:21Z`, and its successful
[Release Tag run](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50713044399)
at main `684ce0443fd4344344282814a1e1a7e96851926b`. Its sole attached asset is
`tool-versions.json`; its asset digest is
`sha256:6602018fa885c0df08f54d045e3bcc0c51d72dda8629b279c346c13507e60430`,
which is **not an image digest**. This unmerged remediation is absent from
that release. The release workflow has no dispatch trigger, image build or
registry push. Adding an invented registry destination would not be running
the standard release pipeline. The publication criterion remains incomplete;
fleet rollout verification is an independent later operational task and does
not hold code delivery.

The FileAPI exploit was not reproduced. Immutable archive hashes and fix ancestry
establish the selected patched browser; the version guard and forced executable
close the original stale-browser selection trigger without a trivial PATH/cache
fallback in the supported MCP launch. Routine minimum-age settings and exclusions
were retained; these npm releases already clear the configured window.

## Module review registration

- `worker/deno/setup/playwright_bundle.ts`: shared exact bundle constants.
- `worker/deno/setup/playwright_fs_compat.ts`: only the optional WSL marker's
  permission denial becomes unavailable; unrelated failures still throw.
- `worker/deno/setup/playwright_fs_preload.ts`: installs that compatibility
  function without reading the environment or making network calls.
- `worker/deno/setup/playwright_mcp_launcher.ts`: checks the selected binary before
  MCP receives navigation, preserves scoped child arguments, forwards shutdown,
  and installs the existing console redactor before logging.
