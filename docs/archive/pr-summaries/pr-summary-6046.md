## Summary

PR #6066 delivered the patched browser bundle (Chromium/headless shell
161.0.8219.4, revision 1260, FFmpeg 1013). This increment records what has
happened since. Releases 2.21.0, 2.22.0 and 2.22.1 shipped it, the final native
runs passed on both architectures, and the identifiers those builds produced are
listed. It also records the browsers measured in the three other repositories
that run browser CI, plus route-ready remediation drafts for each of them. A
test proves the production routing classifier sends each draft to its owning
repository. Registry image digests and filing the three remediations in their
owning repositories remain. Part of #6046.

## Spec

### Intent and Rationale

- The code remediation merged in #6066. What remained was release evidence and
  fleet remediation links, which are records rather than code.
- This run cannot write to other repositories, so each owning repository gets a
  route-ready draft. The operator files it with `route-issue`. The test checks
  that each draft lands in the right repository and keeps the fix-ancestry
  refusal.

### Essential Design Decisions

- The standard release pipeline, `.github/workflows/release-tag.yml`, publishes
  a source tag and an attested `tool-versions.json`. It builds no image. Hosts
  build locally under a content-derived reference, so the recorded image
  identifiers are that reference and the native CI build IDs. No registry digest
  is invented.
- The drafts refuse builds that are not verified to contain the fix, not only
  versions below 159.0.8154.112. Version 160.0.8195.19 is above that floor, but
  its ancestry diverged and it lacks the fix.
- GRQ-validation's Chrome 159.0.8154.58 is marked as inferred. Its log prints no
  version; the value comes from another run on the same runner image.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@a186a00b7abf — since
  2026-12-20T19:34:05Z (issue opened) — 4 overlapping, 0 cited by an owner, 1
  delivered by this issue — INCOMPLETE. Classification: **partially
  superseded**. #6066 (`c0c8f03e4aaa`) delivered the pins, the checksums, CI
  verification and native smoke. #6068 (`15afa394bccf`) refreshed other tool
  pins. #6081 (`a186a00b7abf`) removed Floci from `container/tools.json` and
  added a Floci absence probe to `.github/workflows/container-build.yml`; it
  leaves the browser entries and smoke steps alone. `container/tools.json` at
  2.22.0 and at `main@a186a00b7abf` still pins 161.0.8219.4/1260. #6055
  (`376df8074cf2`) and #6075 (`d4ecf5108be1`) change `SECURITY.md` for provider
  credentials and GitHub App tokens; neither touches the browser or the CVE
  quarantine exemption. The branch merges `main@a186a00b7abf` without conflict.
  `browsers.json` is inside the npm package. `dependency-audit.yml` is
  `.github/workflows/dependency-audit.yml`, which #6066 changed.
- Fleet browsers were read from real CI logs on 21–22 December 2026:
  - GRQ-validation run 50880839479 uses the runner's `/usr/bin/google-chrome`
    (inferred 159.0.8154.58).
  - GRQ-FX-validation run 50630728416 installs `pa11y-ci@3.1.0`, which pulls
    `puppeteer@9.1.1`. That release pins Chromium revision 869685.
  - NEAT-AI-Explore run 50855158889 apt-installed 159.0.8154.112; nothing guards
    that version.
- None of the three repositories has a browser remediation issue or PR.
  AutoTrader #9282 is still open and owns the PWA fix.

## Evidence

- Release status (`docs/security/chromium-6046-provenance.md`, Delivery status):
  - 2.21.0 is tagged at `c0c8f03e4aaa`; Release Tag run 50944506852 succeeded.
  - 2.22.0 and 2.22.1 followed.
  - `container/tools.json` at all three tags pins 161.0.8219.4, revision 1260.
  - The asset digests are tool-manifest digests, not image digests.
- Image identifiers:
  - At 2.22.1, with no deployment selections, the definition reference is
    `vibe-coder:edf6d8c30f0b`.
  - Run 50891244495 (the final pre-merge native build on PR head `d053c5fc`)
    produced AMD64 manifest list `sha256:1799127406dd…` and ARM64 image
    `sha256:e27459d6a556…`.
  - Both architectures logged the offline MCP upgrade, the missing-dependency
    refusal, the old `CHROMIUM_PATH` refusal, and "Browser security smoke
    passed: 161.0.8219.4, revision 1260".
- Security regression:
  `worker/deno/tests/browser_security_6046_test.ts::"fleet browser remediation drafts route to their owning repositories"`
  - It fails on the base branch (`NotFound … GRQ-validation.md`: no draft
    exists) and passes at the head.
  - It runs `classifyIssueRouting` with the route-issue repository constant.
    Each draft must route to its own repository as `implementation`.
  - It checks three section-scoped phrases in each draft: the fixed version
    under Exposure, the live `PLAYWRIGHT_BROWSER_VERSION`/`_REVISION` under
    Required change, and the above-floor refusal under Acceptance.
- Original trigger closed: #6066 closed the original trigger, a baked vulnerable
  browser. From release 2.21.0 onwards, the manifest hosts build from pins only
  the version-guarded 161.0.8219.4 executable. The native runs refused an old
  `CHROMIUM_PATH`, and stale PATH and cache entries did not win. This increment
  closes the gap where remediation drafts accepted any numerically newer build.
  Each draft refuses an above-floor build lacking the fix, and the test pins
  that refusal, so no trivial bypass remains.
- This is a docs/CLI-only change; there is no UI surface.
- Provenance issues: #6046 — Critical CVE-2026-155242: upgrade baked Chromium,
  Playwright MCP and matching CI browser tests; #6017 — Refresh every VibeCoder
  container tool and provider to the current eligible upstream release; #6066 —
  the merged PR of the same title as #6046.

```mermaid
flowchart LR
    M[PR 6066 merged] --> R[Release 2.21.0 tag and attested manifest]
    R --> H[Hosts rebuild locally: content-derived reference]
    F[Fleet CI log readback] --> D[Route-ready drafts]
    D --> T[Routing test: owner repo, fix-ancestry refusal]
    D --> O[Operator: route-issue files in owner repo]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Real browser and MCP smoke tests on AMD64 and ARM64 using synthetic
  inputs, screenshot, navigation and default headless-shell path; report actual
  Chromium version, selected artifact/revision and advisory patch evidence.
  Confirm no old/vulnerable executable can be selected via PATH, stale layer or
  cache. Deterministic mismatch/unsafe-floor regression tests for
  manifest/installer/lock/CI, with clean CI and existing containment tests. —
  evidence: `.github/scripts/browser-security-smoke.ts`, native run 50891244495
  recorded in `docs/security/chromium-6046-provenance.md`, every required check
  green on PR #6066's final head — reviewer: met
- **partial** — Publish rebuilt images through the standard release pipeline
  once green. Record image digests and release status; separate later
  operational fleet rollout verification from code-only acceptance so it does
  not hold delivery. — evidence: Delivery status section of
  `docs/security/chromium-6046-provenance.md` (releases 2.21.0–2.22.1,
  identifiers, rollout kept separate) — reviewer: partial — reason: external:
  the standard pipeline publishes no OCI image, so no registry image digest
  exists. The repository owner must approve a registry destination and
  credentials before a publisher can be added. Fleet rollout verification is a
  separate operational check.
- **partial** — Review all other fleet CI browser uses and link applicable
  repo-specific remediation (not merely a checklist). Coordinate with
  AutoTrader's PWA browser fix. Do not delay the security release behind the
  routine tool refresh. — evidence: `docs/security/routing-6046/`,
  `worker/deno/tests/browser_security_6046_test.ts::"fleet browser remediation drafts route to their owning repositories"`
  — reviewer: partial — reason: external: an operator with write access must run
  the documented `route-issue` loop (provenance doc, "Routing the remediations")
  without `--dry-run`. That files the three drafts in GRQ-validation,
  GRQ-FX-validation and NEAT-AI-Explore. This run's GitHub writes are confined
  to VibeCoder, and those repositories are not declared dependencies. AutoTrader
  #9282 is linked, and the release is independent of #6017.
- **unrequested** — the routing test in
  `worker/deno/tests/browser_security_6046_test.ts` — reviewer: unrequested —
  reason: the reviewer judged it marginal. It is the only check that the
  criterion 3 drafts route to their owners and keep the fix-ancestry refusal.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Quality Gates: a gate that ran and failed was recorded under
  the budget-skip note, and skipped stages were called passed — evidence:
  `docs/archive/pr-summaries/pr-summary-6046.md:181` — reason: fixed in this
  diff (the Test Plan now records the real gate run on the merged head: one
  environment-only live test failed, tracked in open #6082, and the serial pass
  was run separately and passed; the skip note is removed)
- **violation** — Documentation-drift tests, condition 1: the new test built its
  own file URL instead of calling `readRepoDoc` — evidence:
  `worker/deno/tests/browser_security_6046_test.ts:245` — reason: fixed in this
  diff (the test now reads each draft with `readRepoDoc`)
- **clean** — named tests exist; no stubs for other repositories' binaries; no
  workflow changes; no host state, temp-directory, network or shallow-history
  assumptions; no test-only production members; `route-issue` and
  `release-tag.yml` claims checked against head code; closure wording;
  Australian English; commit safety. Review-enforced rules checked:
  section-scoped drift pins, drift condition 2 (the advisory floor appears in no
  module), live values imported (condition 3), pinned-phrase specificity
  (condition 4), dummy and "how" tests, over-engineering, insertion point.

## Test Plan

- Added
  `worker/deno/tests/browser_security_6046_test.ts::"fleet browser remediation drafts route to their owning repositories"`.
  No existing test expectation changed; the diff adds four imported names
  (`classifyIssueRouting`, the browser version and revision constants,
  `ROUTE_ISSUE_VIBECODER_REPO`, and `flat`/`readRepoDoc`/`section`) and widens
  the `@std/assert` import.
- On the final head,
  `deno task test:unit tests/browser_security_6046_test.ts
  < /dev/null` (from
  `worker/deno`): 9 passed, 0 failed. With `docs/security/routing-6046` moved
  away, the new test failed with `NotFound … routing-6046/GRQ-validation.md` (8
  passed, 1 failed).
- `deno fmt`, `deno lint` and `deno check` on the test file passed.
- `./quality.sh < /dev/null` on the head merged with `main@a186a00b7abf` (before
  the one-line `readRepoDoc` test change) reported `Result: FAILED` on the deno
  tests stage only. The parallel pass ran 40,204 tests and failed one:
  `credential_isolation_5849_test.ts` "Issue #5849 (live, optional): the
  credential files mounted in the running container belong to the coding agent's
  account", with
  `PermissionDenied … lstat
  '/home/vibe/.vibe-coder/credentials/gh'`. That
  live probe runs only inside an agent container whose credential paths are
  masked; this diff does not touch it, and it is tracked in open #6082. The gate
  then skipped its serial pass, so the 47 serial files were run directly with
  `deno task test:unit`: 1,020 passed, 0 failed, 2 ignored. Config integration
  and Checkov were skipped (their prerequisites are absent on this host). Every
  other stage passed: the chokepoint scans, workflow hygiene, completeness,
  source targets, Mermaid, markdownlint, Semgrep, Gitleaks, the release-tag
  ruleset, deno lint, deno type check and deno fmt. Required CI runs the full
  suite on the PR.

## Deno regression avoided

None needed: the change adds Markdown drafts and one Deno test; no Node tooling
was considered.

## Merge verification

Required CI on this branch has not run yet (CI not yet verified). Not performed:
registry image publication, operational fleet rollout verification, and filing
the three owning-repository remediations (both are external steps recorded
above).
