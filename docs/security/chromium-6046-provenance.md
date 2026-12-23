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

The earlier [native run 50875458430](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50875458430)
passed on implementation commit `167695ba639c9ef3fda0a0fc196612511afe9f66`.
Both generated Deno commands require cached dependencies for a baked browser.
Each probe starts with a fresh Deno cache copied from the image seed and runs
under `--network none`. The head additionally refreshes seeded npm registry
metadata on existing volumes and includes the launcher/probe paths in the
image-change filter. Its extended offline probe starts with previous-release
MCP metadata, runs production entrypoint seeding, launches the generated MCP
command, and refuses a genuinely missing dependency. The final pre-merge native
[Container Build run 50891244495](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50891244495)
on PR #6066 head `d053c5fc84035872575238f2984b9cfed9c866a1` (built from that
head merged with main) passed the revised probe on both architectures
([AMD64](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50891244495/job/157088443630),
[ARM64](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50891244495/job/157088443642)).
Both logged "Previous-release registry metadata upgraded: generated offline MCP
launch passed", "Genuinely missing MCP dependency refused offline", "Old
CHROMIUM_PATH refused by the runtime version guard", explicit and default
headless-shell probes reporting `161.0.8219.4` revision `1260`, and "Browser
security smoke passed: 161.0.8219.4, revision 1260". AMD64 also logged "MCP
navigation + PNG" for both the explicit Chromium and the stable-installer
default, and captured 11310 bytes of PNG. Every required check on that head
passed, and PR #6066 merged at 2026-12-22T01:25:44Z as
`c0c8f03e4aaa2f28eb031501db5763c2243fdd65`. The measurements in the table
below and its prose are from the earlier run 50875458430.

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

These are the tested local identifiers, **not published registry manifest
digests**; neither run pushed an image to a registry:

| Run | Architecture | Identifier kind | Value |
| --- | --- | --- | --- |
| 50875458430 | AMD64 | Docker image ID (configuration digest) | `sha256:fab665e5f4bf2c1b0b651d35118bd25b79121332cc437968b6233006f6a54746` |
| 50875458430 | ARM64 | Docker image ID (configuration digest) | `sha256:f964f8cf4ff9efa47fdbd91fb61e55582ec2246a0b050b6d5a8d1cf18244cb07` |
| 50891244495 | AMD64 | Local buildx manifest list | `sha256:1799127406dd5031eecaaae209fdb3121e74f5880e08ad5dc87647114d651ed6` |
| 50891244495 | ARM64 | Image ID | `sha256:e27459d6a55643115fa3e45120721415a130fab4d0ebd5f898ab3255c3fa1850` |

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
below. No cross-repository branch or issue was written: these repositories are not declared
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

### Measured runner browsers

Read-only readback of real CI logs measured the browsers below or, where
marked, inferred them. The fixed version is `159.0.8154.112`.

| Repository | Run | Observed browser | Status |
| --- | --- | --- | --- |
| GRQ-validation | [50880839479](https://github.com/stSoftwareAU/GRQ-validation/actions/runs/50880839479) (21 Dec 2026) | Runner `ubuntu-26.04` image version `20261214.36.1`, `PUPPETEER_EXECUTABLE_PATH: /usr/bin/google-chrome`, `pa11y-ci@4.1.1`. The log does not print the Chrome version. **Inferred** `159.0.8154.58`: the NEAT-AI-Explore run below, on the same image version, unpacked `159.0.8154.112` over a preinstalled `159.0.8154.58` | Below the fix: exposed (inferred) |
| GRQ-FX-validation | [50630728416](https://github.com/stSoftwareAU/GRQ-FX-validation/actions/runs/50630728416) (20 Dec 2026) | `npm install -g pa11y-ci@3.1.0` pulled `puppeteer@9.1.1`; its registry tarball (sha256 `ad1df96555a60d80656a349c82d3e8de4e3047e3ff9e08a3a063b6b76a17b1c4`) `lib/cjs/puppeteer/revisions.js` pins chromium `869685`. The executable pa11y launched is not logged | Pinned revision predates the fix; launched executable unmeasured |
| NEAT-AI-Explore | [50855158889](https://github.com/stSoftwareAU/NEAT-AI-Explore/actions/runs/50855158889) (21 Dec 2026) | apt unpacked `google-chrome-stable` `159.0.8154.112-1` over `159.0.8154.58-1` | Patched on that run, but unguarded: it floats with the apt repository and asserts no floor |

NEAT-AI-Explore's open
[PR #687](https://github.com/stSoftwareAU/NEAT-AI-Explore/pull/687) bumps
`npm:playwright` to 1.66.1 in `deno.json`/`deno.lock` only; it does not change
the a11y workflow's system Chrome.

### Routing the remediations

Rechecked on 22 December 2026: there is still no browser remediation issue or
PR in those three repositories, and AutoTrader #9282 is still open. Route-ready
issue drafts are committed at
[`GRQ-validation.md`](routing-6046/GRQ-validation.md),
[`GRQ-FX-validation.md`](routing-6046/GRQ-FX-validation.md) and
[`NEAT-AI-Explore.md`](routing-6046/NEAT-AI-Explore.md) under
`docs/security/routing-6046/`. Filing them in the owning repositories is an
operator step through the worker's `route-issue` command, because this run's
GitHub writes are confined to VibeCoder. The test
`worker/deno/tests/browser_security_6046_test.ts::fleet browser remediation drafts route to their owning repositories`
runs the production classifier over each draft and proves it routes to its
owning repository, with those three repositories and GRQ-AutoTrader configured
as product repositories; the live outcome also depends on the operator's
`.config.json` `repos`. Each draft's first line is its title and its body starts
at line 3. The drafts' acceptance refuses builds not verified to contain the
fix, not just versions below `159.0.8154.112`, because `160.0.8195.19` is above
that floor yet lacks the fix (its ancestry `diverged`, above). To preview the
routing:

```bash
cd worker/deno
for name in GRQ-validation GRQ-FX-validation NEAT-AI-Explore; do
  draft="../../docs/security/routing-6046/${name}.md"
  body="$(mktemp)"
  tail -n +3 "${draft}" > "${body}"
  deno run --allow-all mod.ts route-issue --repo stSoftwareAU/VibeCoder \
    --title "$(sed -n '1s/^# //p' "${draft}")" --body-file "${body}" \
    --dry-run --json
  rm -f "${body}"
done
```

Re-run without `--dry-run` to file. `route-issue` requires each owner
repository in `.config.json` `repos` and write access (its permission step),
deduplicates by title, and applies no label in another repository. The fleet
criterion therefore remains incomplete until they are filed; the AutoTrader
receipt closes the coordination-evidence gap only.

### GRQ-validation remediation target

Owner: `stSoftwareAU/GRQ-validation`, `.github/workflows/a11y.yml`, currently
`ab0ab28d3af916df31fd5a1b5d07ccd054b93ced`. Inferred exposed: the job
log does not print the version, but its runner image version ships
`159.0.8154.58`, below the fix. Replace the unchecked PATH selection
with an integrity-verified patched browser or verify the selected system
browser against an ancestry-verified fixed release before exporting
`PUPPETEER_EXECUTABLE_PATH`. Run the existing pa11y dashboard check against that
executable; test an unsafe selected version and an accepted patched control.
No matching open issue was returned by the current issue list or browser search.

Route-ready draft: [`docs/security/routing-6046/GRQ-validation.md`](routing-6046/GRQ-validation.md).

### GRQ-FX-validation remediation target

Owner: `stSoftwareAU/GRQ-FX-validation`,
`.github/workflows/accessibility.yml`, currently
`8f3306efb9bd035192e37621120450256db17c66`. Measured: its pinned pa11y
pulls a Puppeteer revision that predates the fix, though the launched
executable is unlogged. Resolve the browser pa11y actually
launches, select an integrity-verified patched executable explicitly and assert
its version before running the existing accessibility scan. Cover stale
Puppeteer cache selection and an unsafe-version refusal with a patched control.
The repository's current open issue list is empty.

Route-ready draft: [`docs/security/routing-6046/GRQ-FX-validation.md`](routing-6046/GRQ-FX-validation.md).

### NEAT-AI-Explore remediation target

Owner: `stSoftwareAU/NEAT-AI-Explore`, `.github/workflows/a11y.yml`, currently
`82f334086b2e1627f0cfab2e0173222393eb5f81`. Measured patched on its latest
run but unguarded. Assert the installed system Chrome's
effective version and verified fix ancestry before pa11y uses
`PUPPETEER_EXECUTABLE_PATH`; an apt install alone does not record those facts.
Keep its existing served-docs scan and add unsafe-version refusal with a patched
control. No applicable open browser issue was returned.

Route-ready draft: [`docs/security/routing-6046/NEAT-AI-Explore.md`](routing-6046/NEAT-AI-Explore.md).

These targets and drafts are routing records under `docs/ISSUE-ROUTING.md`, not
claims of changes in those repositories. AutoTrader's existing #9282 remains
the single PWA remediation and needs no competing fix here.

## Delivery status

- [x] Verify npm package integrity and original-fix ancestry.
- [x] Verify Chromium, shell and FFmpeg archives/layouts for both architectures.
- [x] Update exact pins, installer, independent driver graph and seed locks.
- [x] Add version/revision/checksum and workflow regressions; preserve cache fixes.
- [x] Observe patched native AMD64 and ARM64 browser/MCP probe results.
- [x] Record the standard release's publication status and the image
      identifiers it yields.
- [ ] Registry image digests — the standard pipeline publishes no OCI image; a
      registry destination and credentials need owner approval.
- [ ] Link additional owning-repository browser remediations beyond AutoTrader
      — route-ready drafts committed; filing is an operator step.

Release status, read back on 22 December 2026: the standard pipeline
`.github/workflows/release-tag.yml` tags each main push and mints, attests and
publishes `tool-versions.json`. It performs no image build and no registry
push; hosts build locally under a content-derived reference
(`worker/deno/lib/container_launch.ts`, `worker/deno/lib/container_image_hash.ts`).
`container/tools.json` at each tag below pins `browserVersion` 161.0.8219.4 and
`browserRevision` 1260.

| Release | Tag commit | Release Tag run | Published | Asset digest |
| --- | --- | --- | --- | --- |
| 2.21.0 | `c0c8f03e4aaa` (PR #6066) | [50944506852](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50944506852) success | 2026-12-22T01:26:29Z | `sha256:4e0bccca6fd569b9efc299404ead887ecf30d31fa82abd3feacfc1cddd328259` |
| 2.22.0 | `15afa394bccf` | [50947373710](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50947373710) success | 2026-12-22T01:44:38Z | `sha256:d83756946c19973a465ac17f5cd8e2cfc5b657080d4624ec64545dd98fd97099` |
| 2.22.1 | `e09f11563abd` | [50952927424](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50952927424) success | 2026-12-22T02:20:41Z | `sha256:7c641d22b76edc179765ce5c7d6a7ae1144cf430bc8c62ad47f5b0eeeb7e7f93` |

The asset digests are tool-manifest digests, **not image digests**. The last
release before the fix was 2.20.13 (tag commit `d06b743e418d`).

Image identifiers: the definition reference at 2.22.1, with no
deployment-selected container tools, agent providers or extension, is
`vibe-coder:edf6d8c30f0b` (from `deno run --allow-env --allow-read mod.ts
container-image-hash --base-dir ../.. --config <empty {} config>`). Hosts
selecting tools, providers or an extension get a different reference. The
tested run 50891244495 identifiers are listed under "Compatibility and
execution". No published image digest exists, because the standard pipeline
publishes no image and no registry manifest digest.

Rollout: dynamic-mode hosts follow the default branch and rebuild because the
definition changed. Frozen hosts stay on their `pinned_ref` until
`./run.sh upgrade`, so a frozen host pinned before 2.21.0 still builds the old
Chromium 149 bundle. Fleet rollout verification is a separate operational check
and was not performed.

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
