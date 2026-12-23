# Critical CVE-2026-155242: select a patched browser for the GRQ-FX-validation accessibility scan

## Exposure

Google's 17 December 2026 desktop security release fixes critical
CVE-2026-155242 (FileAPI use-after-free). The minimum patched Linux Chrome
stable version is **159.0.8154.112**:
<https://chromereleases.googleblog.com/2026/12/stable-channel-update-for-desktop_01147941507.html>

## Observed in GRQ-FX-validation

- `.github/workflows/accessibility.yml` (reviewed at blob
  `2d171b8ee754b7de8f2ed8c30a6e80f24778d6e8`) installs `pa11y-ci@3.1.0` and
  scans the PWA served from `docs/index.html`.
- Run [50630728416](https://github.com/stSoftwareAU/GRQ-FX-validation/actions/runs/50630728416)
  on 20 December 2026 installed `puppeteer@9.1.1` through pa11y-ci. That
  release pins Chromium revision `869685` (its
  `lib/cjs/puppeteer/revisions.js`), far older than the fix, and the job
  never records which executable pa11y launches.

## Required change

Resolve the browser pa11y actually launches, select an integrity-verified
patched executable explicitly and assert its version against a release verified
to contain the fix (verified by fix ancestry, not by version number alone)
before the existing accessibility scan. Upgrading pa11y-ci alone is not enough
without the version assertion. The known patched reference is Chrome for Testing
161.0.8219.4, revision 1260, which stSoftwareAU/VibeCoder bakes for the same
CVE.

## Acceptance

- A stale Puppeteer cache browser is refused.
- A browser below 159.0.8154.112, or one whose build is not verified to
  contain the fix (by Chromium fix ancestry or maintainer confirmation), is
  refused: 160.0.8195.19, for example, is numerically higher but lacks the
  fix. A verified patched control is accepted.
- The log records the effective browser version.
- The existing accessibility scan still runs.

Source: stSoftwareAU/VibeCoder#6046 — provenance:
<https://github.com/stSoftwareAU/VibeCoder/blob/main/docs/security/chromium-6046-provenance.md>.
