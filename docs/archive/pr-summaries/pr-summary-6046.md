## Summary

PR #6066 delivered the patched browser bundle (Chromium/headless shell
161.0.8219.4, revision 1260, FFmpeg 1013). This increment adds the records that
came after it:

- Releases 2.21.0, 2.22.0 and 2.22.1 shipped the bundle.
- The final native runs passed on both architectures, and the image identifiers
  they produced are listed.
- The browsers measured in the three other repositories with browser CI are
  recorded, with a route-ready remediation draft for each.

A test proves the production routing classifier sends each draft to its owning
repository, and that the provenance record links every draft. Still to do:
registry image digests, and filing the three remediations in their owning
repositories. Part of #6046.

## Spec

### Intent and Rationale

- The code remediation merged in #6066. What remained was release evidence and
  fleet remediation links. These are records, not code.
- This run cannot write to other repositories. Each owning repository therefore
  gets a route-ready draft, which the operator files with `route-issue`. The
  test checks three things: each draft lands in the right repository, keeps the
  fix-ancestry refusal, and is linked from the provenance record.

### Essential Design Decisions

- The standard release pipeline (`.github/workflows/release-tag.yml`) publishes
  a source tag and an attested `tool-versions.json`; it builds no image. Hosts
  build locally under a content-derived reference. The recorded image
  identifiers are that reference and the native CI build IDs, and no registry
  digest is invented.
- The drafts keep the remediation targets' existing fix-ancestry requirement.
  They refuse any build not verified to contain the fix, not only versions below
  159.0.8154.112. Version 160.0.8195.19 is above that floor but has diverged
  ancestry and lacks the fix.
- GRQ-validation's Chrome 159.0.8154.58 is marked as inferred. Its log prints no
  version, so the value comes from another run on the same runner image.
- The routing test also reads the provenance record's "Routing the remediations"
  section, a file that existed on base. The security-fix gate keeps files a
  branch adds at their head version
  (`worker/deno/lib/security_fix_discrimination.ts` header), so a test that read
  only the new drafts passed on base.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@1c47f05773ad — since
  2026-12-20T19:34:05Z (issue opened) — 4 overlapping, 0 cited by an owner, 1
  delivered by this issue — INCOMPLETE. Classification: **partially
  superseded**.
  - #6066 (`c0c8f03e4aaa`) delivered the pins, checksums, CI verification and
    native smoke.
  - #6068 (`15afa394bccf`) refreshed other tool pins.
  - #6081 (`a186a00b7abf`) removed Floci from `container/tools.json` and added a
    Floci absence probe to `.github/workflows/container-build.yml`. It leaves
    the browser entries and smoke steps alone.
  - #6055 (`376df8074cf2`) and #6075 (`d4ecf5108be1`) change `SECURITY.md` for
    provider credentials and GitHub App tokens. Neither touches the browser or
    the CVE quarantine exemption.
  - `container/tools.json` on main still pins 161.0.8219.4/1260.
  - The branch merges `main@1c47f05773ad` without conflict.
  - The two paths the record did not check: `browsers.json` is inside the npm
    package, and `dependency-audit.yml` is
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
  - Run 50891244495, the final pre-merge native build on PR head `d053c5fc`,
    produced AMD64 manifest list `sha256:1799127406dd…` and ARM64 image
    `sha256:e27459d6a556…`.
  - Both architectures logged:
    - the offline MCP upgrade
    - the missing-dependency refusal
    - the old `CHROMIUM_PATH` refusal
    - "Browser security smoke passed: 161.0.8219.4, revision 1260"
- Security regression test:
  `worker/deno/tests/browser_security_6046_test.ts::"fleet browser remediation drafts route to their owning repositories"`
  - **Red on base:** with the base-branch
    `docs/security/chromium-6046-provenance.md` restored, it failed with
    `AssertionError: no heading containing "Routing the remediations"` (8
    passed, 1 failed).
  - **Green at head:** 9 passed, 0 failed.
  - **What it asserts:**
    - the provenance record's routing section links each draft as
      `(routing-6046/<file>)`
    - each draft's title and body layout matches what the runbook expects
    - `classifyIssueRouting`, given the route-issue repository constant, routes
      each draft to its own repository as `implementation`
    - three section-scoped phrases in each draft: the fixed version under
      Exposure, the live `PLAYWRIGHT_BROWSER_VERSION`/`_REVISION` under Required
      change, and the refusal of a build above the floor but without the fix
      under Acceptance
- Original trigger closed: #6066 closed the original trigger, a baked vulnerable
  browser.
  - From release 2.21.0, the manifest hosts build from pins only the
    version-guarded 161.0.8219.4 executable.
  - The native runs refused an old `CHROMIUM_PATH`, and stale PATH and cache
    entries did not win.
  - This increment adds no new code path. The new fleet drafts keep the existing
    fix-ancestry requirement, so a numerically newer build without the fix is
    still refused. The test pins that refusal and the provenance links, and no
    trivial bypass is left.
- This is a docs-and-test change with no UI surface.
- Provenance issues:
  - #6046 — Critical CVE-2026-155242: upgrade baked Chromium, Playwright MCP and
    matching CI browser tests
  - #6017 — Refresh every VibeCoder container tool and provider to the current
    eligible upstream release
  - #6066 — the merged PR of the same title as #6046
  - #6082 — Live credential-mount probe in credential_isolation_5849_test.ts
    fails ./quality.sh inside agent runs (PermissionDenied on lstat)

```mermaid
flowchart LR
    M[PR 6066 merged] --> R[Release 2.21.0 tag and attested manifest]
    R --> H[Hosts rebuild locally: content-derived reference]
    F[Fleet CI log readback] --> D[Route-ready drafts]
    D --> P[Provenance record links each draft]
    D --> T[Routing test: owner repo, fix-ancestry refusal, links]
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

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Prose about the PR's own change: the summary said this
  increment closed a gap where drafts accepted any newer build, but no drafts
  existed on base and the base targets already required fix ancestry — evidence:
  `docs/archive/pr-summaries/pr-summary-6046.md` — reason: fixed in this diff
  (the Evidence now says the new drafts keep the existing fix-ancestry
  requirement)
- **violation** — PR summary matches the head: the gate result was dated before
  only "the one-line `readRepoDoc` change", omitting the later test change and
  main merge — evidence: `docs/archive/pr-summaries/pr-summary-6046.md` —
  reason: fixed in this diff (the gate was re-run on the final head and the Test
  Plan records that run)
- **violation** — PR summary matches the head: wrong count of imported names,
  and the coverage list omitted the provenance-link and layout assertions —
  evidence: `docs/archive/pr-summaries/pr-summary-6046.md` — reason: fixed in
  this diff (the Test Plan and Evidence now list all seven names and every
  assertion)
- **clean** — no existing test expectation changed; named tests exist; no stubs
  for other repositories' binaries; no workflow changes; no host state,
  temp-directory, network or shallow-history assumptions; no test-only
  production members; `route-issue` and `release-tag.yml` claims checked against
  head code; closure wording; Australian English; commit safety. Review-enforced
  rules checked:
  - documentation-drift conditions 1–4: section scope, a rule held in no module,
    live values imported, specific pins
  - dummy and "how" tests
  - over-engineering and DRY
  - insertion point

## Test Plan

- Added
  `worker/deno/tests/browser_security_6046_test.ts::"fleet browser remediation drafts route to their owning repositories"`.
  - No existing test expectation changed.
  - The diff adds seven imported names in four statements:
    `classifyIssueRouting`, `PLAYWRIGHT_BROWSER_REVISION`,
    `PLAYWRIGHT_BROWSER_VERSION`, `ROUTE_ISSUE_VIBECODER_REPO`, `flat`,
    `readRepoDoc` and `section`.
  - It also widens the `@std/assert` import with `assertStringIncludes`.
- On the final head,
  `deno task test:unit tests/browser_security_6046_test.ts
  < /dev/null` (from
  `worker/deno`) gave 9 passed, 0 failed.
- With only `docs/security/chromium-6046-provenance.md` restored to its
  `origin/main` version, the new test failed with
  `no heading containing
  "Routing the remediations"` (8 passed, 1 failed). The
  file was then restored to its head version.
- `deno fmt`, `deno lint` and `deno check` on the test file passed.
- `./quality.sh < /dev/null` on the final head (`5a4f8fd9d2`, merged with
  `main@1c47f05773ad`) reported `Result: FAILED`, on the deno tests stage only:
  - The parallel pass ran 40,252 tests and failed one:
    `worker/deno/tests/credential_isolation_5849_test.ts` "Issue #5849 (live,
    optional): the credential files mounted in the running container belong to
    the coding agent's account", with
    `PermissionDenied … lstat
    '/home/vibe/.vibe-coder/credentials/gh'`.
  - That live probe runs only inside an agent container whose credential paths
    are masked. This diff does not touch it, and open #6082 tracks it.
  - The gate then skipped its serial pass, so I ran it directly with
    `deno task test:unit --serial-only`: 1,020 passed, 0 failed, 2 ignored.
  - Config integration and Checkov were skipped because their prerequisites are
    absent on this host.
  - Every other stage passed: the chokepoint scans, workflow hygiene,
    completeness, source targets, Mermaid, markdownlint, Semgrep, Gitleaks, the
    release-tag ruleset, deno lint, deno type check and deno fmt.
  - Required CI runs the full suite on the PR.

## Deno regression avoided

None needed: the change adds Markdown drafts and one Deno test, so no Node
tooling was considered.

## Merge verification

Required CI on this branch has not run yet (CI not yet verified). Not performed,
and recorded above as external steps: registry image publication, operational
fleet rollout verification, and filing the three remediations in their owning
repositories.
