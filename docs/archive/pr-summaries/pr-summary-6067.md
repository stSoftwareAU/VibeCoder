# Remove the vulnerable Floci 2.3.0 from the worker image (Issue #6067)

## Summary

The worker image baked Floci 2.3.0, which is inside the vulnerable range
(`< 2.7.0`) of two critical advisories: CVE-2026-156316 (GHSA-rx5g-fxx9-fc5r)
and CVE-2026-156317 (GHSA-jvv3-hmpf-c8qj). Nothing live still used it, so this
PR deletes Floci rather than upgrading it:

- the `FLOCI_IMAGE` build stage, its `COPY --from`, and `floci` from the install
  list in `container/Containerfile`;
- the image and toolchain entries in `container/tools.json`;
- `container/toolchains/floci.sh`;
- the pre-push gate's `test-floci.sh` deploy check;
- their tests, docs and the regenerated dependency inventory.

A single list, `RETIRED_CONTAINER_TOOLS` in
`worker/deno/lib/container_manifest.ts`, now stops Floci being pinned again.
Both CI image builds (amd64 and arm64) also run an in-image probe that fails if
anything named `floci` is in the built image.

Part of #6067. The remaining items are the CI build results and image
identities, which only CI on this PR can supply. Fleet rollout is operational
and separate.

## Spec

### Intent and Rationale

- I checked both advisories upstream: they are critical, apply to versions
  `< 2.7.0`, and 2.7.0 is the first patched release (published 15 Dec 2026).
  2.3.0 is affected.
- Removal was chosen over upgrading because no active consumer remains (see
  Undiscoverable Facts). The issue prefers deletion once the migration is
  complete.
- The pre-push `floci cloudformation` check was removed rather than kept. It ran
  `test-floci.sh`, which starts the baked binary, and no repository tracks that
  script any more. Keeping it would have been fallback code for a consumer that
  does not exist.

### Essential Design Decisions

- `RETIRED_CONTAINER_TOOLS` is the one owner of the rule. Four places read it:
  - `parseImage`, `parseTool` and `parseToolchain` refuse a retired name (image
    repository's last path segment, tool name, toolchain id or command).
  - `findContainerfileViolations` refuses a `FROM`, `COPY --from` or
    `--mount from=` naming a retired image. It reads `\`-joined instructions
    through the shared `logicalInstructions`, which `runInstructions` now also
    uses.
  - `checkRetiredToolsWorkflow` ties the CI probe's arguments to the list.
- Any Floci version is refused, including 2.7.0. Reinstating Floci is a
  deliberate edit to the constant, not a pin bump.
- The probe runs `--user root --network none` with a read-only mount. It fails
  loud when its `find` does not complete, so an unreadable directory can never
  be reported as absent.
- The fleet policy text that lets monitored repositories keep Floci in their own
  CI for a recorded gap was left unchanged (`CODING-STANDARDS.md` "Retain Floci
  only for documented gaps" and its twin in
  `prompts/coding_guidelines/prompt.md`). It governs other repositories' CI
  services, not this image. Changing it is a policy change this issue does not
  ask for.

### Undiscoverable Facts

- Intent revalidation:
  `Intent revalidation: review — reviewed main@8e61bba91fdb — since 2026-12-21T20:13:33Z (issue opened) — 2 overlapping, 0 cited by an owner, 0 delivered by this issue`.
  Classification: **actionable**. The two listed commits, #6068 (refresh of the
  Claude and Codex pins, #6017) and #6066 (Chromium/Playwright, #6046), touch
  other entries in `container/tools.json` and leave Floci at 2.3.0.
- Consumer inventory, from GitHub code search over `stSoftwareAU` for `floci`
  and `test-floci.sh`: the only hits are VibeCoder itself and run logs in
  `GRQ-VibeCoder-logs`. No monitored repository tracks `test-floci.sh` or
  references Floci.
- In VibeCoder, the live consumers were the image install and the pre-push
  planner. Both are removed. What remains are the checks that _detect_ Floci in
  monitored repositories' workflows (`aws_emulator_in_ci_check.ts`,
  `aws_emulator_workflow_check.ts`, the best-practices template) and the policy
  text above. They do not install or run it.
- Whether running fleet hosts are exploitable is unverified, and nothing here
  claims compromise. A host keeps the old binary until it runs an image built
  from this commit. That rollout is operational, not part of this PR's
  acceptance.

## Evidence

Backend, container and CI change only. There are no UI files.

```mermaid
flowchart LR
    M[container/tools.json] -->|parseContainerManifest| R{RETIRED_CONTAINER_TOOLS}
    C[container/Containerfile] -->|findContainerfileViolations| R
    W[container-build.yml<br/>amd64 + arm64] -->|checkRetiredToolsWorkflow| R
    W --> P[retired-tools-absent.sh<br/>in the built image]
    R -->|floci| X[refused]
    P -->|floci or floci-* found,<br/>or search incomplete| X
```

- `worker/deno/tests/container_manifest_test.ts::parseContainerManifest refuses a Floci toolchain pin at any version (Issue #6067)`
  is the security regression test. With the base `container/tools.json`,
  `container/Containerfile` and `worker/deno/lib/container_manifest.ts`
  restored, it failed with `Expected function to throw`. It passes at the head.
  The same red-then-green run covered the committed-files test, the image-pin
  test and the Containerfile test.
- `worker/deno/tests/pre_push_gate_test.ts::planChangedFileChecks: a repo that tracks test-floci.sh no longer plans a Floci deploy test (Issue #6067)`:
  against the base planner it failed, planning
  `bash infra/cloudformation/test-floci.sh`. It passes at the head.
- **Original trigger closed:** the vulnerable binary reached the image only
  through the `FLOCI_IMAGE` stage, the `COPY --from=floci` and the `floci`
  fragment. All three are deleted.
  - A rebuild cannot silently restore them: the manifest parser refuses a Floci
    image, tool, toolchain id or command. The Containerfile check refuses a
    `FROM`, `COPY --from` or `--mount from=` naming a Floci image, including
    through an `ARG`, a re-wrapped line or another registry.
  - `findToolchainInstallViolations` already refuses an install id with no
    manifest pin.
  - The in-image probe fails on any `floci` or `floci-*` path, or on an
    incomplete search.
  - The one remaining runtime path, the pre-push planner, is deleted.
  - I know of no bypass short of editing `RETIRED_CONTAINER_TOOLS` itself, and
    that edit is reviewed.
- Advisory provenance:
  `gh api repos/floci-io/floci/security-advisories/GHSA-rx5g-fxx9-fc5r` and
  `…/GHSA-jvv3-hmpf-c8qj` both give severity critical, with `io.floci:floci`
  vulnerable `< 2.7.0` and patched in `2.7.0`. The 2.7.0 release is tagged on
  2026-12-15T06:48:25Z.
- Issue numbers this diff cites:
  - #6067: Critical security: remove obsolete Floci or upgrade to >=2.7.0
    (CVE-2026-156316, CVE-2026-156317)
  - #3367: Install a digest-pinned native floci binary in the worker container
  - #3727: Pre-PR gate: run the Floci CloudFormation deploy test locally for
    infra changes
  - #5109: Container: add the official AWS Emulator with an isolated test runner
  - #5110: CI: migrate VibeCoder's AWS tests to AWS Emulator and record real
    coverage gaps

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Inventory active consumers, including worker commands, tests,
  launchers, generated workflows and monitored repos — evidence: this summary's
  Undiscoverable Facts (code search across `stSoftwareAU`),
  `worker/deno/lib/pre_push_gate.ts` — reviewer: partial — reason: the reviewer
  saw only the diff; the inventory is recorded in this summary
- **met** — Prefer complete deletion of Floci if the migration is complete:
  remove image stage, manifest entries, install fragment, executable/wrapper,
  obsolete tests/docs/configuration and any remaining live references —
  evidence: `container/Containerfile`, `container/tools.json`,
  `container/toolchains/floci.sh` (deleted),
  `docs/audits/dependency-inventory.md` — reviewer: partial — reason: the
  reviewer counted the fleet policy text on monitored repositories' own CI as a
  live reference; it neither installs nor runs Floci here and is left as a
  policy decision (see Essential Design Decisions)
- **met** — Do not retain legacy fallback code merely for compatibility —
  evidence:
  `worker/deno/tests/pre_push_gate_test.ts::planChangedFileChecks: a repo that tracks test-floci.sh no longer plans a Floci deploy test (Issue #6067)`
  — reviewer: met
- **partial** — If removed, prove absence from freshly built images and no
  active CI/runtime path can reinstall it — evidence:
  `.github/scripts/retired-tools-absent.sh`,
  `.github/workflows/container-build.yml`,
  `worker/deno/tests/retired_tools_absent_script_test.ts::retired-tools-absent - a search root that does not exist is never reported absent (Issue #6067)`,
  `worker/deno/tests/container_manifest_test.ts::container-build workflow runs the retired-tools absence probe on both architectures (Issue #6067)`
  — reviewer: partial — reason: CI not yet verified — remaining:
  merge-verification-only
- **met** — Preserve official AWS Emulator integration, least privilege, egress,
  mounts and credential isolation; no privileged container or Docker socket
  exposure, no security gate weakening — evidence:
  `.github/workflows/aws-emulator.yml` and the emulator fragment unchanged;
  probe uses `--network none` and a read-only mount — reviewer: met
- **met** — No unrelated tool refresh or deployment gate — evidence: no other
  pin changes in `container/tools.json` — reviewer: met
- **partial** — Fresh AMD64 and ARM64 builds and actual binary
  provenance/version or absence verification — evidence: the
  `Verify retired tools are absent from the image` step in both jobs of
  `.github/workflows/container-build.yml` — reviewer: partial — reason: CI not
  yet verified — remaining: merge-verification-only
- **met** — tests reject stale vulnerable pins, mismatched digests and fallback
  references — evidence:
  `worker/deno/tests/container_manifest_test.ts::parseContainerManifest refuses a Floci toolchain pin at any version (Issue #6067)`,
  `worker/deno/tests/container_manifest_test.ts::parseContainerManifest refuses a Floci image pin (Issue #6067)`,
  `worker/deno/tests/container_manifest_test.ts::findContainerfileViolations flags a Floci build stage or COPY --from (Issue #6067)`
  — reviewer: met
- **partial** — Run existing AWS Emulator synthetic integration/smoke tests,
  containment regressions, manifest tests and normal CI — evidence: manifest,
  install-toolchain, pre-push and `issue_5110_aws_emulator_workflow_test.ts`
  suites run locally, plus the full `./quality.sh` (Test Plan) — reviewer:
  partial — reason: CI not yet verified — remaining: merge-verification-only
- **met** — Verify matching effective CI/container dependencies — evidence:
  `docs/audits/dependency-inventory.md` regenerated by
  `supply-chain-gate --write-inventory`, `checkRetiredToolsWorkflow` — reviewer:
  met
- **met** — No live secrets or operator-only evidence needed to merge code —
  evidence: the probe and tests need neither — reviewer: met
- **partial** — Record built image/release identities and distinguish
  operational fleet rollout verification from implementation acceptance —
  evidence: the probe prints `Retired-tools candidate: <image id> (<os>/<arch>)`
  in each CI job; fleet rollout is set apart in Undiscoverable Facts — reviewer:
  partial — reason: CI not yet verified — remaining: merge-verification-only
- **met** — Keep this independently mergeable; #6017 owns routine refresh only
  and must not duplicate or delay this fix — evidence: no change depends on
  #6017 — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Never fail silently: the probe's `find` exit status was lost
  and it ran as the unprivileged image user — evidence:
  `.github/scripts/retired-tools-absent.sh:37` — reason: fixed in this diff
- **violation** — A script-running test must be registered in the integration
  manifest — evidence:
  `worker/deno/tests/retired_tools_absent_script_test.ts:16` — reason: fixed in
  this diff
- **violation** — A workflow behaviour change extends the validator with
  negative tests for each invariant (skip, soft, masked) — evidence:
  `worker/deno/tests/container_manifest_test.ts:3024` — reason: fixed in this
  diff
- **violation** — Writing a gate over text: a re-wrapped `COPY --from` and
  `RUN --mount from=` were missed — evidence:
  `worker/deno/lib/container_manifest.ts:2315` — reason: fixed in this diff
- **violation** — Prose about the PR's own change: "a rebuild cannot reinstate
  it" overclaimed — evidence: `docs/CONTAINER.md:240` — reason: fixed in this
  diff
- **clean** — Reviewed with no finding: named tests exist, no permissive stubs,
  the removed tests cover genuinely removed behaviour (the Floci fragment and
  planner), no dummy or "how" tests, Australian English, temp-directory
  isolation, no secret or workflow exposure.

## Test Plan

- **Added**
  - `worker/deno/tests/container_manifest_test.ts`:
    - committed files carry no Floci;
    - refusals of Floci toolchain, image and `tools[]` pins, each with
      look-alike and renamed controls;
    - Containerfile `FROM`, direct, `ARG`, re-wrapped `COPY --from` and
      `RUN --mount from=` cases, with stage-alias controls;
    - workflow probe validator: delete, comment, drop name, extra name, skip,
      soft and masked, per job.
  - `worker/deno/tests/retired_tools_absent_script_test.ts` (integration suite)
    runs the real script: clean root, present directory, upper-case name,
    `floci-*` file, look-alike control, invalid name, missing search root, and
    the host-mode usage error.
  - `worker/deno/tests/pre_push_gate_test.ts::planChangedFileChecks: a repo that tracks test-floci.sh no longer plans a Floci deploy test (Issue #6067)`
    has a markdownlint positive control.
- **Removed, because the behaviour is genuinely gone**
  - The eight `container/toolchains/floci.sh - …` tests in
    `worker/deno/tests/install_toolchains_test.ts` (the fragment is deleted).
  - The `floci` fixture in `worker/deno/tests/toolchain_selfcheck_test.ts` (the
    pin is deleted).
  - The four Floci planner tests and the "a failing Floci deploy test blocks the
    push" test in `worker/deno/tests/pre_push_gate_test.ts` (the planner is
    deleted). "A failing changed-check blocks the push" is still covered by that
    file's cspell blocking test.
- **Edited:** `worker/deno/tests/container_image_change_filter_test.ts` adds the
  probe script to the image-affecting paths, and nothing was lost.
- **Results**
  - The targeted runs passed: `container_manifest_test.ts`,
    `retired_tools_absent_script_test.ts`, `integration_test_manifest_test.ts`
    (176 passed), `install_toolchains_test.ts`, `toolchain_selfcheck_test.ts`,
    `container_image_hash_test.ts`, `pre_push_gate_test.ts` (218 passed),
    `supply_chain_gate_test.ts` (62 passed),
    `container_image_change_filter_test.ts`,
    `container_build_probe_paths_test.ts`,
    `issue_5110_aws_emulator_workflow_test.ts` (303 passed), and
    `deno task check:manifests` (passed).
  - `./quality.sh < /dev/null` on head `6c62b5386`:
    `Result: PASSED (with skipped checks)`. Every stage passed, including deno
    tests, semgrep, gitleaks and the completeness checks. `config integration`
    was skipped (no `.config.json`) and `checkov` was skipped (no binary).
- **Not run here:** the Docker image builds and the probe's host mode. There is
  no Docker in this container, so those run in CI on this PR.
