# Chromium bundle verification — issue 6046

Verified on 21 December 2026 against VibeCoder
`684ce0443fd4344344282814a1e1a7e96851926b`. **The browser upgrade is incomplete.**
The committed browser pins remain unchanged; the cache fixes do not remediate
CVE-2026-155242. No rebuilt image or release digest was produced.

## Candidate decision

| Package | Browser metadata | Decision |
| --- | --- | --- |
| MCP 0.0.88 | Requires both `playwright` and `playwright-core` at exactly `1.67.0-alpha-2026-12-17` | Exact dependencies verified from the npm registry and package tarball |
| Core `1.67.0-alpha-2026-12-17` | Chromium and headless shell `160.0.8195.19`, revision `1259`; FFmpeg `1013` | Rejected: upstream source retains the unfixed error path and the tag does not contain the original fix by ancestry |
| Core `1.66.1` | Chromium and headless shell `161.0.8219.4`, revision `1260`; FFmpeg `1013` | Source ancestry verified; binary integrity, layouts and MCP compatibility remain unverified |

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

## Browser download failure

The official URL
`https://cdn.playwright.dev/builds/cft/161.0.8219.4/linux-arm64/chrome-linux-arm64.zip`
redirected to `storage.googleapis.com/chrome-for-testing-public/…`, where the
proxy refused the connection. The `linux64` Chrome URL failed likewise.
A direct request to the storage URL reported:

```text
curl: (56) CONNECT tunnel failed, response 403
```

The old Playwright ARM64 URL under `dbazure/download/playwright/builds/`
redirected to `playwright.download.prss.microsoft.com`, also refused with 403.
Playwright's direct `cdn.playwright.dev/builds/chromium/1260/` fallback returned
404. Egress policy, TLS verification and installation isolation were not changed.
Chromium/headless-shell archive hashes and layouts therefore remain unverified.

The executing machine is ARM64. Its existing `chromium --version` reported
`Chromium 149.0.7827.0`; `CHROMIUM_PATH` was `/usr/local/bin/chromium` and
`PLAYWRIGHT_BROWSERS_PATH` was `/opt/playwright-browsers`. No Docker, Podman or
x86-64 QEMU executable was found on PATH. No navigation of untrusted content
was performed with that browser.

## Installation and cache map

| Surface | Current path or behaviour |
| --- | --- |
| Image browser | `container/Containerfile` downloads and checks browser zips, then links `CHROMIUM_PATH` |
| Pins | `container/tools.json`; MCP and installer constants in `worker/deno/setup/screenshot.ts` |
| MCP launch | `generateMcpConfig` in `worker/deno/setup/screenshot.ts`; per-run config in `worker/deno/lib/agent_mcp_config.ts` |
| Offline npm graph | `container/deno-seed/{deno.json,deno.lock,seed.ts}`; copied into durable Deno cache by `container/entrypoint.sh` |
| Image identity | `worker/deno/lib/container_image_hash.ts` now includes the three seed files |
| CI browser execution | `.github/workflows/container-build.yml` contains explicit-path launch, default headless-shell screenshot and MCP probes |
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

## Remaining acceptance

- [x] Verify exact candidate npm dependencies and package integrity.
- [x] Establish original-fix ancestry and identify the alpha candidate's gap.
- [x] Invalidate image and scheduled audit caches on browser seed changes.
- [ ] Obtain and verify Chrome and headless-shell archives on both architectures.
- [ ] Prove a compatible MCP/browser bundle, then update pins and installation
      paths together, including host screenshot setup and seed locks.
- [ ] Add unsafe-version, revision, checksum and selection regressions through
      the real installer and launch paths; run the synthetic browser/MCP probes
      on AMD64 and ARM64, including default headless shell and stale selection.
- [ ] Complete repo-specific fleet remediation links beyond AutoTrader.
- [ ] Deliver authorised release evidence and image digests through the existing
      release/build process; record later rollout separately.

The original vulnerable browser rendering trigger remains open. Not checked:
patched binary execution, MCP compatibility, container builds, publication or
operational rollout. No exploit reproduction or successful remediation is claimed.
