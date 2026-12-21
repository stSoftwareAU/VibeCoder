## Summary

Invalidate cached images when the offline browser dependency seed changes, and
key both scheduled Deno audit caches on the worker lock, seed lock and runner
architecture. Extend workflow validation to reject stale, duplicate or partial
cache restores. Part of #6046. **The vulnerable browser remains installed; this
branch does not complete the CVE remediation and is not release-ready.**

## Spec

### Intent and Rationale

- Browser seed changes previously left the content-derived image reference
  unchanged. Including all three seed inputs prevents that stale-image reuse.
- The scheduled audit cache omitted the separate MCP dependency graph. Its
  new identity includes both lockfiles and architecture without restore keys.

### Essential Design Decisions

- Keep #6046 independent of routine refresh #6017. Do not install the newest
  MCP browser merely because its major version exceeds the stable fixed floor:
  its source lacks the fix. Revision 1260 is a candidate, not a verified bundle.
- Retain verified downloads, offline runtime, credential and mount isolation.
  No fabricated browser hashes, unverified fallback or egress exception was added.
- Publication requires a completed bundle and passing pre-merge checks. No merge,
  release, image publication or rollout was performed.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@684ce0443fd4 — since 2026-12-20T19:34:05Z (issue opened) — NOT verified: `browsers.json` is named without a directory and is not a file at the root of main, so it was not checked; `dependency-audit.yml` is named without a directory and is not a file at the root of main, so it was not checked.
  Classification: **actionable**. Manual GitHub API history checks found no
  subsequent main commits for the manifest, Containerfile, screenshot setup,
  seed lock or actual `.github/workflows/{container-build,dependency-audit}.yml`.
  Current main has no `INTENT.md` (contents API returned 404). `browsers.json`
  is `package/browsers.json` inside each verified npm core tarball, not a
  VibeCoder source file.
- Official Chromium downloads redirect to a storage host refused with HTTP 403.
  The ARM64 environment has no Docker, Podman or x86-64 QEMU on PATH.
- MCP 0.0.88 still requires exactly `1.67.0-alpha-2026-12-17` for playwright
  and core. Re-downloaded npm packages passed SHA-512 integrity verification;
  their SHA-256 values, browser metadata and FFmpeg hashes match the
  [provenance record](../../security/chromium-6046-provenance.md).

## Evidence

- [Published CVE record](https://github.com/CVEProject/cvelistV5/blob/main/cves/2026/155xxx/CVE-2026-155242.json)
  identifies Chromium bug 589815779 and fixed stable version 159.0.8154.112.
  GitHub compare reconfirmed the original fix
  `03192c103d0a56634aa499ab0e0170aa6b82ed28` is an ancestor of
  `161.0.8219.4` (revision 1260), but not `160.0.8195.19` (revision 1259).
  The source checks and verified package/FFmpeg hashes are in the provenance record.
- `worker/deno/tests/container_image_hash_test.ts::resolveContainerImageReference - browser seed changes invalidate cached images`
  failed against base production files because the image reference stayed equal.
  `worker/deno/tests/audit_config_test.ts::dependency audit validators reject stale browser caches`
  failed against base production files because validation returned no refusal.
  Both passed with this branch's production files. The base runs used an archive
  of `origin/main` with only these test files overlaid.
- The cache trigger is closed: all three seed files enter the real image hash,
  and the two scheduled cache identities include both locks and architecture.
  **The original vulnerable-rendering trigger remains open.** No CVE exploit
  reproduction or successful browser remediation is claimed.
- Fleet indexed-source review and owning workflow paths are recorded in
  `docs/security/chromium-6046-provenance.md`; AutoTrader's applicable remediation
  is [GRQ-AutoTrader #9282](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/9282),
  verified open. The two other repositories lack linked remediation.
- Provenance checked: #6046 — Critical CVE-2026-155242: upgrade baked Chromium,
  Playwright MCP and matching CI browser tests; #6017 — Refresh every VibeCoder
  container tool and provider to the current eligible upstream release;
  GRQ-AutoTrader #9282 — Critical CVE-2026-155242: upgrade GitHub Actions PWA
  Playwright/Chromium to verified patched browser.
- Backend/cache changes; no visual surface changed. No patched browser screenshot
  or live MCP run is claimed.

```mermaid
flowchart LR
    S[Offline browser seed files] --> H[Image reference hash]
    W[Worker lock] --> C[Scheduled audit cache key]
    L[Seed lock] --> C
    A[Runner architecture] --> C
    C --> V[Workflow validation]
```

## Acceptance Criteria

- **missing** — Real browser and MCP smoke tests on AMD64 and ARM64 using synthetic inputs, screenshot, navigation and default headless-shell path; report actual Chromium version, selected artifact/revision and advisory patch evidence. Confirm no old/vulnerable executable can be selected via PATH, stale layer or cache. Deterministic mismatch/unsafe-floor regression tests for manifest/installer/lock/CI, with clean CI and existing containment tests.
  reason: Cache invalidation and regressions are implemented, but the browser
  upgrade, compatibility, unsafe-floor/installer checks and actual patched binary
  execution remain undone. Official archive retrieval returned HTTP 403; browser
  hashes and layouts remain unverified. The existing vulnerable pins are unchanged.
- **missing** — Publish rebuilt images through the standard release pipeline once green. Record image digests and release status; separate later operational fleet rollout verification from code-only acceptance so it does not hold delivery.
  reason: Bundle implementation and green pre-merge checks are absent. No image
  was built or published and no digest exists for this change. After an approved
  complete fix, the existing `release-tag.yml` records the main release and tool
  manifest, while the container launcher builds its content-derived image;
  publication evidence and later rollout evidence remain separate.
- **missing** — Review all other fleet CI browser uses and link applicable repo-specific remediation (not merely a checklist). Coordinate with AutoTrader's PWA browser fix. Do not delay the security release behind the routine tool refresh.
  reason: The indexed-source review identifies AutoTrader and two further owning
  repositories in the provenance record. Only AutoTrader has a remediation link;
  the review is not a complete fleet runtime inventory. No cross-repository
  writes were made to undeclared repositories.

## Test Plan

- Final targeted command from `worker/deno`:
  `deno task test:unit tests/audit_config_test.ts tests/container_image_hash_test.ts tests/workflow_hardening_test.ts tests/container_manifest_test.ts tests/setup_screenshot_test.ts tests/container_containment_test.ts tests/agent_mcp_config_test.ts tests/agent_containment_limits_3701_test.ts tests/container_image_selection_test.ts`
  — **341 passed, 0 failed, 1 ignored**. The existing live container test
  `container containment - the launcher-produced container is contained` was
  ignored because no supported container runtime is available; deterministic
  containment and MCP configuration checks passed.
- Added cache tests in `worker/deno/tests/audit_config_test.ts` cover valid keys,
  missing architecture/seed/namespace, absent or duplicate cache steps, partial
  restores, folded YAML keys and comments. Both scheduled jobs are exercised.
  Validator corpus: `.github/workflows/dependency-audit.yml` at base produced
  the two expected stale-key findings; head produced none. False positives: 0;
  false negatives: 0. Archives are outside this YAML validator's scope.
- `worker/deno/tests/container_image_hash_test.ts` tests each seed file through
  `resolveContainerImageReference`. Existing behaviour assertions were retained.
  `worker/deno/tests/workflow_hardening_test.ts` changes the audit workflow's
  expected cache identity; exact-key, action-pin, path and no-restore protection
  remains. Audit fixtures now include the required cache so earlier checks still
  reach their named conditions. No existing assertion was removed.
- Targeted `deno fmt --check`, `deno lint`, `deno check --frozen` and
  `git diff --check` passed for the changed TypeScript files. No dependency or
  installer behaviour was changed by the cache-validation commit.

<!-- vibe-quality-gate-skipped required="1080s" remaining="1030s" -->

**Full quality gate skipped — not enough run budget.** The full gate is skipped: it needs 1080s (gate assumed 15m plus 180s to fix, commit and push) and only 1030s of run budget remain. The targeted checks (formatter, linter, type check and the tests covering the change) were run instead; the worker runs the full gate again before the PR is raised.

## Merge verification

No PR was created. Security-fix closure evidence is incomplete because the
original browser trigger remains open. CI, full quality, two-architecture
browser/MCP execution, container build, publication digests and rollout are
unverified. No independent reviewer was dispatched; this executor was explicitly
instructed not to delegate.

Not checked or completed: browser remediation and release acceptance above.
The CVE exposure remains unremediated by this branch.
