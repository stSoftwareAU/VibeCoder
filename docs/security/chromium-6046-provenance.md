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
| Core `1.66.1` | Chromium and headless shell `161.0.8219.4`, revision `1260`; FFmpeg `1013` | Selected external browser: source ancestry and both architectures' archive integrity/layout verified; native compatibility execution pending |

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
| `playwright@1.67.0-alpha-2026-12-17` | `63f4d0babb0b7669fb53ff5155dab1557f8ca33bee17bb0478d4771d0bfd8931` |
| `playwright-core@1.67.0-alpha-2026-12-17` | `4cd0cba24275f0d7fbda71e441642005e8f7f0fc937f09ed7bf3d53c5ed899f1` |
| `playwright-core@1.66.1` | `278b23535e0c0047aba3e773dc6733320afcc029d045664ee56b6e0d272ec743` |
| FFmpeg `1013/ffmpeg-linux.zip` | `ee986434d158f74fb5d9c5ff1092026ceedb63f324fe90b5be89460926b7b679` |
| FFmpeg `1013/ffmpeg-linux-arm64.zip` | `457360e803a7d8d5f8f7f5ecf562b2d338f6b4f7f86339d0c31938a451e8878b` |

FFmpeg archives were downloaded through
`https://cdn.playwright.dev/builds/ffmpeg/1013/`. Both contain `ffmpeg-linux`
and `COPYING.LGPLv2.1`. Their lengths were 2,302,701 bytes (AMD64) and
2,037,513 bytes (ARM64). These values have not been installed as product pins.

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

The live synthetic probe against this worker's existing baked browser stopped
with `Unexpected browser 149.0.7827.0` before navigation. This is an observed
unsafe-version refusal, not patched-image acceptance. The new native CI probe
runs both explicit and default headless-shell navigation/PNG capture, then MCP
from the real generated config with explicit and default resolution and a stale
cache/PATH candidate, under `--network none`.

Native candidate AMD64/ARM64 execution: pending. Image publication and digests:
not produced. Operational rollout: not checked. The standard release path runs
after merge and remains separate from those later operational observations.

## Installation and cache map

| Surface | Current path or behaviour |
| --- | --- |
| Image browser | `container/Containerfile` downloads and checks browser zips, then links `CHROMIUM_PATH` |
| Pins | `container/tools.json`; shared constants in `worker/deno/setup/playwright_bundle.ts`, re-exported by screenshot setup |
| MCP launch | `generateMcpConfig` invokes the browser-verifying launcher; per-run config remains in `agent_mcp_config.ts` |
| Offline npm graph | `container/deno-seed/{deno.json,deno.lock,seed.ts}`; copied into durable Deno cache by `container/entrypoint.sh` |
| Image identity | `worker/deno/lib/container_image_hash.ts` now includes the three seed files |
| CI browser execution | Both native image jobs invoke `.github/scripts/browser-security-smoke.sh`; existing AMD64 probes remain |
| Audit cache | `.github/workflows/dependency-audit.yml` now keys on both lockfiles and runner architecture under `deno-browser-v2` |
| Managed workflows | No Playwright/Chromium install found in `workflow_definitions.ts`, `setup/workflow_sync.ts` or `lib/idle_task_templates/` |
| Existing browser validators | `worker/deno/lib/container_manifest.ts`; existing tests in `worker/deno/tests/container_manifest_test.ts` and `setup_screenshot_test.ts` |

## Fleet CI review

GitHub indexed-code searches for Playwright and Chromium in organisation YAML
workflows identified the paths below. This is an indexed-source review, not a
runtime inventory or proof that every fleet repository was searched.

| Repository and workflow | Observed selection and remediation |
| --- | --- |
| [AutoTrader quality](https://github.com/stSoftwareAU/GRQ-AutoTrader/blob/Develop/.github/workflows/quality.yml) | PWA job installs headless shell using Playwright `1.60.0`; cache names that version. Existing remediation is [AutoTrader #9282](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/9282), verified open |
| [AutoTrader cache warm](https://github.com/stSoftwareAU/GRQ-AutoTrader/blob/Develop/.github/workflows/cache-warm.yml) | Chromium search hit is cleanup of `/usr/local/share/chromium`, not a Playwright install |
| [GRQ-validation a11y](https://github.com/stSoftwareAU/GRQ-validation/blob/main/.github/workflows/a11y.yml) | Selects runner Chrome/Chromium from PATH for pa11y without an effective version floor; no open issue matching this CVE was returned |
| [GRQ-FX-validation accessibility](https://github.com/stSoftwareAU/GRQ-FX-validation/blob/Develop/.github/workflows/accessibility.yml) | Installs `pa11y-ci@3.1.0`; browser is transitive and no effective version is asserted; no open issue matching this CVE was returned |

The latter two workflows belong to their respective repositories, not this
checkout. No cross-repository branch or issue was written. The browser work
remains independent of the routine refresh [VibeCoder #6017](https://github.com/stSoftwareAU/VibeCoder/issues/6017),
whose current scope explicitly assigns browser remediation to #6046.

## Delivery status

- [x] Verify npm package integrity and original-fix ancestry.
- [x] Verify Chromium, shell and FFmpeg archives/layouts for both architectures.
- [x] Update exact pins, installer, independent driver graph and seed locks.
- [x] Add version/revision/checksum and workflow regressions; preserve cache fixes.
- [ ] Observe patched native AMD64 and ARM64 browser/MCP probe results.
- [ ] Record the standard release's publication status and image digests.
- [ ] Link additional owning-repository browser remediations beyond AutoTrader.

The FileAPI exploit was not reproduced. Binary version checks, immutable archive
hashes, source fix ancestry and offline selection close the known rendering
trigger in the candidate configuration; native compatibility and release status
remain unverified until the checks above finish. Routine minimum-age settings
and exclusions were retained: these npm releases already clear the configured
window; the advisory-specific security policy does not grant a routine bypass.

## Module review registration

- `worker/deno/setup/playwright_bundle.ts`: shared exact bundle constants.
- `worker/deno/setup/playwright_fs_compat.ts`: only the optional WSL marker's
  permission denial becomes unavailable; unrelated failures still throw.
- `worker/deno/setup/playwright_fs_preload.ts`: installs that compatibility
  function without reading the environment or making network calls.
- `worker/deno/setup/playwright_mcp_launcher.ts`: checks the selected binary before
  MCP receives navigation, preserves scoped child arguments, forwards shutdown,
  and installs the existing console redactor before logging.
