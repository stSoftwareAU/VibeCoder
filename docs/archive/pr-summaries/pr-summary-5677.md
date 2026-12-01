## Summary

Releases now carry SLSA build provenance for their `tool-versions.json`, and
hosts check it. `.github/workflows/release-tag.yml` mints the manifest, attests
it with `actions/attest-build-provenance`, and only then publishes it. The
id-token and attestations write grants sit on the `tag` job only.
`worker/deno/lib/release_check.ts` verifies the downloaded manifest with
`gh attestation verify`. An unverified manifest is still used, with a warning
that `./run.sh upgrade` and setup's update-mode step print.
`repo-settings-harden` reports the immutable-releases setting without changing
it, and the report names the `gh release upload --clobber` conflict. Closes
#5677.

## Spec

### Intent and Rationale

- A frozen host trusted the release asset as it was downloaded. Provenance lets
  the host tell an asset built by `release-tag.yml` on `main` apart from one put
  there by any other route.
- Verification warns and does not refuse, as the issue asks ("a launch warning
  first"). The module's rule that nothing throws is kept: every fault becomes
  `provenance: { verified: false, warning }` on a successful lookup.
- Immutable releases are reported through `repo_settings_harden.ts`, which setup
  runs as an admin, and not through the weekly `github_actions_audit` scanner.
  The worker's own token gets 404 from `immutable-releases`. A scanner finding
  with no `FINDING_STEP_KIND` entry would also fail the issue lane that picks it
  up (`worker/deno/lib/admin_only_finding.ts`).

### Essential Design Decisions

- The workflow runs mint → attest → publish as three steps. The attestation
  comes before the upload, so a failed attestation is a red run with no asset. A
  re-run then finds no asset, and mints and attests again. The validator refuses
  `continue-on-error` on the attest step.
- `gh attestation verify` pins
  `--signer-workflow
  <repo>/.github/workflows/release-tag.yml`,
  `--source-ref refs/heads/main` and `--deny-self-hosted-runners`
  (`RELEASE_WORKFLOW_PATH`, `RELEASE_SOURCE_REF`). It reads a file path, so
  `ReleaseCheckDeps` gains a required `withTempFile` seam. The real one stages
  the file in a fresh temporary directory and always removes it.
- The immutable-releases report is a held `skipped` step, which is never sent,
  dry run or not. It is read only when the repository has at least one release,
  and not at all when the issue lane's `onlyKinds` leaves it out. A 404 is
  reported as "read as off (GitHub answered 404, which it also answers a token
  without admin read)".
- The `--clobber` upload branch is documented, not removed, because the issue
  leaves its resolution for the later enforcement issue.

### Undiscoverable Facts

- Observed this run: VibeCoder's recent releases (2.11.23–2.11.25) report
  `immutable: true`, so the setting is already on here, as
  `docs/RELEASE-TAGGING.md` says.
  `gh api repos/stSoftwareAU/VibeCoder/immutable-releases` returns
  `gh: Not Found (HTTP 404)` to the worker's token.
- Observed this run: GitHub's attestations API answers an unattested digest with
  `gh: Not Found (HTTP 404)`. In this sandbox, `gh attestation verify` (gh
  2.103.2) exits 1 with
  `Error creating Sigstore verifier: no valid Sigstore
  verifiers could be initialized`,
  because the Sigstore trust root cannot be reached. Both lines are used as test
  fixtures.
- `actions/attest-build-provenance` v4.2.2 was resolved this run to
  `4d101475d8b20a2381f78447822ac1eab6504dd8` (published 2026-08-06, past the 24h
  quarantine).

## Evidence

The change is backend, CI and docs only (no UI file). It is shown by the tests
below.

```mermaid
flowchart LR
    T[tag created] --> M["mint tool-versions.json<br/>(publish=false if the asset exists)"]
    M -->|publish=true| A["attest-build-provenance<br/>(id-token + attestations, tag job only)"]
    A --> P["gh release create / upload"]
    P --> H["host: gh release download"]
    H --> V{"gh attestation verify<br/>signer release-tag.yml, refs/heads/main"}
    V -->|ok| OK["provenance verified"]
    V -->|fails / missing / timeout| W["tools still used + warning<br/>(upgrade, setup)"]
```

The `gh attestation verify` fake contract: a command exits 0 when verified and
non-zero when not, with stderr as the cause, as the
`gh attestation verify
--help` text of gh 2.103.2 describes. The
`attestedRelease` boundary fake in `release_check_test.ts` models that contract
for the supplied artifact and signer policy. It exits 0 only when the staged
file holds the manifest the release attested and the call names the repository,
the `release-tag.yml` signer workflow, `--source-ref refs/heads/main` and
`--deny-self-hosted-runners`. Tests assert `releaseToolVersions`' returned
tools, tag and provenance for accepted and rejected inputs, not the call count
or the argument vector. The failing-verify tests use the two observed failure
lines above. Not observed: gh's own success output, and its wording around a 404
once Sigstore initialises.

Provenance cited in the diff: #5677: Build provenance for release assets, and
report immutable releases (insider-threat chapter 18).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — `release-tag.yml` attests `tool-versions.json`, with the extra
  permissions on the `tag` job only. — evidence:
  `worker/deno/tests/release_tag_workflow_test.ts::release-tag.yml - only the tagging job holds the write grants`,
  `::release-tag.yml - the manifest is attested before it is published` and the
  seven `provenance: …` negative tests — reviewer: met
- **met** — `release_check.ts` checks the attestation and warns when it is
  missing or fails, with tests for both outcomes. — evidence:
  `worker/deno/tests/release_check_test.ts::releaseToolVersions - attestation missing (a release minted before #5677) is a warning, not an error`,
  `::releaseToolVersions - a failed attestation is a warning carrying the cause, not an error`,
  `worker/deno/tests/upgrade_command_test.ts::upgrade - an attestation failure warns but still upgrades`,
  `worker/deno/tests/setup_update_mode_test.ts::runUpdateModeSetup - a non-interactive run with an unverified manifest warns and still pins`
  — reviewer: partial — reason: the reviewer found no test of the "missing"
  outcome; the missing-attestation test above was added after its review
- **met** — The immutable-releases setting is reported, not changed, and the
  `--clobber` conflict is written up in that report. — evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::planRepoSettingsHardening - a 404 on immutable releases plans one held, skipped report naming the --clobber conflict (Issue #5677)`,
  `::planRepoSettingsHardening - immutable releases off, on, malformed or absent (Issue #5677)`
  (the enabled state reports "are on" and keeps the `--clobber` explanation),
  `::hardenRepo - immutable releases already on is reported without writes (Issue #5677)`,
  `::applyRepoSettingsPlan - the held immutable-releases step is skipped and nothing is written under --apply (Issue #5677)`
  — reviewer: met
- **partial** — `gate` is green on the PR. — evidence: the targeted runs under
  Test Plan; `./quality.sh` was not rerun on this head — reviewer: missing —
  reason: CI not yet verified — remaining: merge-verification-only
- **unrequested** — the releases-list pre-read in `hardenRepo`, which also adds
  a failure line when that list cannot be read — reviewer: unrequested — reason:
  it keeps the report to repositories that publish releases, where immutability
  applies, and stops a no-release repository from getting a report line on every
  setup run
- **unrequested** — the clobber note names VibeCoder's own `release-tag.yml` on
  every repository that has a release — reviewer: unrequested — reason: the
  issue asks for that conflict to be written up in the report, and the note says
  where the known instance lives

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Check where you insert: the attestation bullet broke the
  "published before it" reference in `docs/RELEASE-TAGGING.md` — evidence:
  `docs/RELEASE-TAGGING.md:302` — reason: fixed in this diff (moved after that
  bullet)
- **violation** — prose about the PR's own change was unscoped (it implied every
  immutable release is attested) — evidence: `docs/RELEASE-TAGGING.md:302` —
  reason: fixed in this diff (scoped to releases cut after #5677)
- **violation** — workflow invariant documented but not validated
  (`continue-on-error` on the attest step) — evidence:
  `.github/workflows/release-tag.yml:157` — reason: fixed in this diff
  (`provenanceProblems` rule and negative test)
- **violation** — a stub must mirror the real callee's contract
  (`gh attestation verify`) — evidence:
  `worker/deno/tests/release_check_test.ts:63` — reason: fixed in this diff (the
  contract and the observed failure lines are named under Evidence; a
  missing-attestation fixture taken from the observed API output was added)
- **violation** — branch outcome untested (non-404 `immutable-releases` read
  error) — evidence: `worker/deno/lib/repo_settings_harden.ts:2055` — reason:
  fixed in this diff
  (`hardenRepo - an unreadable immutable-releases setting fails the line, naming the endpoint, never skipped (Issue #5677)`)
- **violation** — branch outcome untested (warning on the "left untouched"
  message) — evidence: `worker/deno/commands/upgrade.ts:281` — reason: fixed in
  this diff (the unreachable addition was removed)
- **clean** — failure reasons assert the cause text; the no-throw `Result`
  contract holds when `withTempFile` throws; existing harden tests still reach
  their logic (unknown routes answer 404, so the new read is a no-op); the
  action is SHA-pinned and in the dependency inventory; `${{ }}` stays out of
  `run:` bodies; Australian English. Review-enforced rules checked: Check where
  you insert, and documentation-drift tests (none added).

## Test Plan

- Added or extended:
  - `worker/deno/tests/release_tag_workflow_test.ts`: `provenanceProblems`
    checks the job-only grants, no grant at workflow level, the SHA-pinned
    attest step, the attested subject, the mint → attest → publish order, the
    publish gate and no `continue-on-error`. The real workflow gives no
    problems. Seven single-mutation negative tests each give exactly one
    problem.
  - `worker/deno/tests/release_check_test.ts`: the `attestedRelease` boundary
    fake (staged bytes plus repository, signer workflow, source ref and
    `--deny-self-hosted-runners`), tests for verified,
    `different artifact bytes
    or signer are unverified`, failed (observed
    Sigstore line), missing (observed `Not Found (HTTP 404)`), timed out,
    staging failure and a throwing seam, plus
    `createDefaultReleaseCheckDeps - withTempFile stages the file and removes it afterwards`.
    Each asserts the returned tools, tag and provenance or warning.
  - `worker/deno/tests/upgrade_command_test.ts` and
    `worker/deno/tests/setup_update_mode_test.ts`: the warning is printed and
    the pin still proceeds, both interactively and not; a verified release
    prints no warning.
  - `worker/deno/tests/repo_settings_harden_test.ts`: planner (404, off, on,
    malformed, absent), apply (skipped, no write), and `hardenRepo` (with
    release, without release, `onlyKinds` with a positive control, releases read
    error, setting read error, already on). The planner and `hardenRepo` tests
    for the enabled state assert the emitted "are on" report, with no write
    under dry run or `--apply`.
- Existing tests edited:
  - `release_tag_workflow_test.ts`: the asserts moved to the step that now holds
    them, the mint step or the publish step. "only the tagging job holds
    contents: write" became "… holds the write grants", with the exact
    three-grant map. The issue requires the two extra grants. Each moved
    assertion is kept, and the order and publish gate are also pinned by
    `provenanceProblems`.
  - `release_check_test.ts` "returns all three recorded versions": it dropped
    `assertEquals(calls.length, 2)` and the check that the second call named
    `tool-versions.json`. Base behaviour made obsolete: the lookup made exactly
    two gh calls and pinned the asset name on the call vector. Remaining
    behaviour: the same three tools and the tag are asserted, and the asset is
    still downloaded by name, since the `attestedRelease` fake serves the
    manifest only for `--pattern tool-versions.json`. New: it asserts
    `provenance: { verified: true }`. Covering path::test:
    `worker/deno/tests/release_check_test.ts::releaseToolVersions - returns all three recorded versions`
    and
    `::releaseToolVersions - different artifact bytes or signer are unverified`.
  - `upgrade_command_test.ts`, `release_notice_test.ts` and
    `setup_update_mode_test.ts`: fixture-only changes (a verify response, a
    `withTempFile` member, `provenance: { verified: true }`). No expected value
    changed.
- No existing fixture needed a change for the new harden read; existing fakes
  answer unknown routes with 404, which reads as "no release".
- Runs on the working tree on top of `d91a9964`, from `worker/deno`, with
  `env -u CONFIG_PATH`: these 15 files passed, 437 passed and 0 failed:
  `release_check`, `release_notice`, `release_tag_workflow`,
  `repo_settings_harden`, `setup_update_mode`, `setup_update_mode_refusal`,
  `setup_ps1_update_mode`, `upgrade_command`, `admin_only_finding`,
  `setup_repo_settings_harden`, `setup_repo_settings_audit_close`,
  `supply_chain_gate`, `release_integrity_docs`, `workflow_file_checks` and
  `spawn_chokepoint_indirection_1378`.
- Not checked: a live `gh attestation verify` against a real attested release
  (none exists until this merges, and Sigstore is unreachable here), and zizmor
  (not installed here).
