# Critical CVE-2026-155242: assert the patched Chrome version before the NEAT-AI-Explore pa11y scan

## Exposure

Google's 17 December 2026 desktop security release fixes critical
CVE-2026-155242 (FileAPI use-after-free). The minimum patched Linux Chrome
stable version is **159.0.8154.112**:
<https://chromereleases.googleblog.com/2026/12/stable-channel-update-for-desktop_01147941507.html>

## Observed in NEAT-AI-Explore

- `.github/workflows/a11y.yml` (reviewed at blob
  `5f1df40626f525f9bf2330f8790f4111e83001fe`) installs
  `google-chrome-stable` from Google's apt repository and runs pa11y with
  `PUPPETEER_EXECUTABLE_PATH=/usr/bin/google-chrome-stable` against the
  served docs user interface.
- Run [50855158889](https://github.com/stSoftwareAU/NEAT-AI-Explore/actions/runs/50855158889)
  on 21 December 2026 unpacked 159.0.8154.112 over the runner image's
  159.0.8154.58, so that run used the patched version. Nothing asserts it: the
  apt install takes whatever version the repository serves and the job records
  no floor.

## Required change

Assert the installed Chrome's effective version against a release verified to
contain the fix (verified by fix ancestry, not by version number alone) before
pa11y uses it. Keep the existing served-docs scan. The known patched reference
is Chrome for Testing 161.0.8219.4, revision 1260, which stSoftwareAU/VibeCoder
bakes for the same CVE.

## Acceptance

- A browser below 159.0.8154.112, or one whose build is not verified to
  contain the fix (by Chromium fix ancestry or maintainer confirmation), is
  refused: 160.0.8195.19, for example, is numerically higher but lacks the
  fix. A verified patched control is accepted.
- The log records the effective browser version.
- The existing served-docs scan still runs.

Source: stSoftwareAU/VibeCoder#6046 — provenance:
<https://github.com/stSoftwareAU/VibeCoder/blob/main/docs/security/chromium-6046-provenance.md>.
