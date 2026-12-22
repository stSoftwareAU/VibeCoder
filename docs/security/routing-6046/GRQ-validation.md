# Critical CVE-2026-155242: verify a patched Chrome before the GRQ-validation pa11y scan

## Exposure

Google's 17 December 2026 desktop security release fixes critical
CVE-2026-155242 (FileAPI use-after-free). The minimum patched Linux Chrome
stable version is **159.0.8154.112**:
<https://chromereleases.googleblog.com/2026/12/stable-channel-update-for-desktop_01147941507.html>

## Observed in GRQ-validation

- `.github/workflows/a11y.yml` (reviewed at blob
  `9e877480c3fd8fe9d63488bfd0101f0f2bbfb941`) exports
  `PUPPETEER_EXECUTABLE_PATH=/usr/bin/google-chrome` from the runner's PATH
  and runs `pa11y-ci@4.1.1` against the dashboard user interface pages.
- Run [50880839479](https://github.com/stSoftwareAU/GRQ-validation/actions/runs/50880839479)
  on 21 December 2026 used runner image `ubuntu-26.04` version
  `20261214.36.1`. Another workflow run on that same runner image version on
  21 December 2026 unpacked `google-chrome-stable` 159.0.8154.112 over a
  preinstalled 159.0.8154.58, so this job's PATH Chrome is 159.0.8154.58 —
  below the fixed version — and nothing in the job checks the version it
  launches.

## Required change

Replace the unchecked PATH selection with an integrity-verified patched
browser, or verify the selected system browser's reported version against the
fixed release before exporting `PUPPETEER_EXECUTABLE_PATH`. Keep the existing
pa11y dashboard check running against that executable. The known patched reference is Chrome for Testing 161.0.8219.4, revision 1260, which stSoftwareAU/VibeCoder bakes for the same CVE.

## Acceptance

- A browser reporting a version below 159.0.8154.112 is refused, and a patched
  control is accepted.
- The job log records the effective browser version it launched.
- The existing pa11y dashboard targets still run.

Source: stSoftwareAU/VibeCoder#6046 — provenance:
<https://github.com/stSoftwareAU/VibeCoder/blob/main/docs/security/chromium-6046-provenance.md>.
