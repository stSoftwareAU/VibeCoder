# PR Summary — Issue #6016: arm64 CI build of the Node 24.24.0 image

## Summary

PR #6027 (merged as `6c3cf2fc`) raised the container's Node.js runtime to
24.24.0 and added the pin, checksum and drift tests. This follow-up covers what
#6027 left: normal CI built only the amd64 image. A new `container-arm64` job in
`.github/workflows/container-build.yml` builds the image on GitHub's hosted
`ubuntu-24.04-arm` runner. It fails unless the image reports `aarch64` and its
`node --version` and `npm --version` equal the `node` and `npm` pins in
`container/tools.json`. A new validator, `findArm64BuildViolations` in
`worker/deno/lib/container_manifest.ts`, is wired into the supply-chain gate as
the `arm64-ci-build` rule. It fails when that job, its build or either
comparison is missing or short-circuited, or when the job, the build step or the
verify step can be skipped by anything other than an unchanged image or moved
off bash. It matches text, so code made unreachable inside a step is not
detected. The summary also records the image evidence that #6027's own CI
produced. The arm64 build has not run yet (it first runs on this PR's CI), the
advisory exemption is still not exercised for Node, and publishing waits for
#6022. Part of #6016.

## Spec

### Intent and Rationale

- The issue asks that "Both architectures build/verify through normal CI". The
  fleet's Mac hosts run arm64 images, but CI only ever built amd64, so an arm64
  image could ship a runtime nobody checked.
- A dedicated arm64 job that builds the image and compares Node and npm against
  the manifest is the smallest change that meets this. Re-running every amd64
  image check on arm64 would double the job's cost for little Node-specific
  gain.

### Essential Design Decisions

- The job reads the pins from `container/tools.json` with `jq`, so the manifest
  stays the single source of truth. Like the `container` job, it always runs and
  its steps skip when no image-affecting path changed. The validator therefore
  refuses a job-level `if:` and any `continue-on-error`. A step counts towards
  the build or a comparison only when its `if:` is absent or exactly
  `env.IMAGE_CHANGED == 'true'` (the same exact string the `container` job's
  agent-run step must carry) and it sets no `shell:` and no `env:`. The job must
  have `needs: changes`, an `IMAGE_CHANGED` of exactly
  `${{ needs.changes.outputs.image }}`, no env beyond `IMAGE` and
  `IMAGE_CHANGED`, and no `container:`. No step may write `GITHUB_ENV` or
  `GITHUB_PATH`, and neither the job nor the workflow may set a default run
  shell. These mirror the `container` job's rules in
  `worker/deno/lib/aws_emulator_workflow_check.ts`. That checker's helpers are
  written for the `container` job and its agent-run step, so they are mirrored
  here rather than reused.
- `findArm64BuildViolations` reads the workflow as YAML, never as raw text. A
  workflow that does not parse is a violation, never a pass. Its production
  caller is the supply-chain gate (`findArm64CiBuildGaps`), which CI runs in
  `validate-scripts / supply-chain-gate`. A tree with no `container-build.yml`
  or no manifest is not checked.
- The advisory exemption is not extended to Node. Node runtime advisories are
  not in any feed `quarantine_exemption.ts` reads (it handles only npm and
  crates.io). Container toolchain pins are raised by hand, with no automated
  bumper to gate. A Node advisory source would have no production caller, and
  nodejs.org is unreachable from this run, so its real output could not be
  observed.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@6c3cf2fc573f — since
  2026-12-18T21:39:54Z (issue opened). The worker's own check was unverified.
  - I listed the commits myself with
    `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-18T21:39:54Z&path=<file>"`.
    For `container/tools.json`, `container/Containerfile` and `.node-version`
    the only commit is `6c3cf2fc57` (PR #6027, this issue's first PR).
    `INTENT.md` has none.
  - Classification: **partially superseded**. #6027 delivered the pin, the
    signed checksums, the consistency and drift tests, and the advisory record;
    this PR takes the remainder.
- The `container-build / container` job of #6027's CI run (job `155670305056`,
  head `a8628d9c`) was read with
  `gh api --allow-escape-sequences repos/stSoftwareAU/VibeCoder/actions/jobs/155670305056/logs`.
  `gh run view --log` was refused with `Forbidden` from the results host. The
  quoted lines are under Evidence.
- `hub.docker.com` and `nodejs.org` are unreachable from this run. Floci's pin
  is recorded in `container/tools.json` as a multi-arch OCI index, and
  `docs/CONTAINER-IMAGE.md` records linux/arm64 builds. So the arm64 build is
  expected to pass, but this PR's CI is its first run.
- The defined `spec-reviewer` and `standards-reviewer` agents returned
  `You've reached your Fable limit` (HTTP 429), so both reviews ran as
  general-purpose sub-agents with the same brief and only the diff (plus the
  issue body or `CODING-STANDARDS.md`).

## Evidence

Workflow, validator and gate change; no UI file is touched.

**amd64 image built from #6027's head `a8628d9c`**
(`container-build /
container`, 2026-12-19, quoted from the job log):

| What                        | Log line                                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node tarball checksum       | `#15 0.329 /tmp/node.tar.xz: OK`                                                                                                                                  |
| Build-time `node --version` | `#15 1.488 v24.24.0` (the layer ran; it was not `CACHED`)                                                                                                         |
| Image `node --version`      | `node: node --version -> v24.24.0`                                                                                                                                |
| Image `npm --version`       | `npm: npm --version -> 12.2.1`                                                                                                                                    |
| Worker self-check           | `toolchain-selfcheck: ok node 24.24.0`, `ok npm 12.2.1`, `ok graft 0.25.0`, `ok markdownlint-cli2 0.24.1`                                                         |
| Graft headers               | `graft native modules ok: tree-sitter tree-sitter-go …`                                                                                                           |
| Playwright                  | `playwright-core: Version 1.61.0-alpha-1778188671000 (pinned 1.61.0-alpha-1778188671000)`; the headless Chromium launch, screenshot and MCP navigate steps passed |
| Provider                    | `claude: claude -> 2.1.322 (Claude Code)`                                                                                                                         |
| Image manifest list         | `sha256:585faa3885754da6f4f0a488fedc796325ece2d5b2a6d654e6326be1e5346c6f`                                                                                         |
| Image config                | `sha256:53a955163acea579d4fceb9d5b813fa1bff0e20b832542bdf77dc57c911b8bdc`                                                                                         |

**markdown-lint CI on 24.24.0** (`markdown-lint / markdownlint`, job
`155670226103`, same head): `Resolved .node-version as 24.24.0`,
`node: v24.24.0`, `markdownlint-cli2 v0.24.1`, `Summary: 0 issues in 0 files`.

The image is built in CI and never pushed; the digests above are of the CI
image, not a published one.

```mermaid
flowchart LR
    T["container/tools.json<br/>node 24.24.0, npm 12.2.1"] --> A["container job (amd64)<br/>full image checks"]
    T --> R["container-arm64 job<br/>ubuntu-24.04-arm"]
    R --> B["docker build"] --> V["uname -m = aarch64<br/>node/npm --version = pins<br/>else exit 1"]
    W["container-build.yml"] --> G["supply-chain gate<br/>arm64-ci-build rule"]
    G -- "job, build or comparison missing,<br/>job or step if:, constant IMAGE_CHANGED,<br/>continue-on-error" --> F["finding → CI fails"]
```

- **Original trigger closed:** the trigger is an image whose Node runtime
  predates 24.24.0. #6027 closed it for the pin and the amd64 build. This PR
  closes the remaining arm64 gap: the arm64 image is now built in CI and the job
  exits 1 unless its `node --version` is exactly `v` plus the manifest pin. The
  supply-chain gate fails if the job, its build or its comparison is removed,
  commented out, short-circuited with `|| true`, or tolerated with
  `continue-on-error`. It also fails if the job is made skippable: a job-level
  `if:`, a step-level `if:` other than `env.IMAGE_CHANGED == 'true'` on the
  build or verify step (`if: false`, or the skip notice's `!= 'true'`), a
  step-level `IMAGE_CHANGED` override, or a job `IMAGE_CHANGED` that is not
  `${{ needs.changes.outputs.image }}`, a missing `needs: changes`, a step that
  writes `GITHUB_ENV` or `GITHUB_PATH`, a `shell:` or `env:` on a counted step,
  a default run shell on the job or workflow, a job `container:`, or job env
  beyond `IMAGE` and `IMAGE_CHANGED` (such as `BASH_ENV`). Bypasses that remain:
  - The rule matches text, so it cannot see code made unreachable inside a
    counted step (an early `exit 0`, or an `if false; then … fi` wrapper). It
    also cannot see a `node_reported` assigned from the pin instead of the probe
    while an unused probe line remains, an obfuscated `GITHUB_ENV` write, a
    `docker` shim installed with sudo, or a `uses:` action that exports
    environment. Each needs a deliberate edit to the arm64 job, visible in
    review.
  - Out of scope: the `changes` job's own path filter, which the `container`
    job's checker already guards, and a change to `quality.yml` that stopped
    calling `container-build.yml`, which would remove every container check at
    once.
- **Issue numbers this diff adds as provenance:**
  - #6016: Security: update VibeCoder Node.js 24 runtime and container to
    patched 24.24.0 or later

## Test Plan

- Added `worker/deno/tests/container_arm64_build_6016_test.ts` (25 tests). Each
  reads the committed `container-build.yml` or an edited copy of it, and each
  edited copy is checked to differ from the original:
  - The committed workflow gives no violation (allowed control).
  - Each of these edits gives exactly one violation, matched on a distinctive
    phrase:
    - no arm64 job;
    - the Node probe commented out or short-circuited with `|| true`;
    - the build short-circuited;
    - the Node comparison block deleted, or its `exit 1` replaced by `true`;
    - the npm probe commented out, or the npm comparison block deleted;
    - a job-level `if: false`;
    - `continue-on-error: true` on the job or on a step;
    - a step-level `if: false` on the build step, or the build step gated on
      `env.IMAGE_CHANGED != 'true'`;
    - a step-level `IMAGE_CHANGED: "false"` on the build step;
    - a job `IMAGE_CHANGED: "false"` in place of
      `${{ needs.changes.outputs.image }}`;
    - the build step gated on `${{ env.IMAGE_CHANGED == 'true' }}`, which is not
      the exact gate string;
    - `needs: changes` removed from the arm64 job;
    - the skip-notice step writing `IMAGE_CHANGED=false` to `GITHUB_ENV`;
    - a job-level `defaults.run.shell: cat {0}`;
    - `BASH_ENV` added to the job env;
    - a job `container: alpine:3`.
  - A step-level `if: false`, `shell: cat {0}` or `env:` (a different `IMAGE`)
    on the verify step gives exactly two violations, one for node and one for
    npm.
  - YAML that does not parse gives a violation that quotes the parser message,
    not a pass.
- Added to `worker/deno/tests/supply_chain_gate_test.ts`:
  **`supply-chain-gate: a container build with no arm64 job fails with arm64-ci-build (Issue #6016)`**.
  It runs the whole gate on fixture trees built with
  `makeCleanTreeWithInventory`. A `container-build.yml` with only an
  `ubuntu-latest` job gives only `arm64-ci-build`. The committed workflow gives
  no `arm64-ci-build` finding (allowed control).
- **Red on base, green at head (the security-fix replay):** in a disposable
  worktree at the head, the base versions of every changed non-test file
  (`.github/workflows/container-build.yml`, `docs/CONTAINER.md`,
  `docs/SUPPLY-CHAIN-GATE.md`, `worker/deno/lib/container_manifest.ts`,
  `worker/deno/lib/supply_chain_gate.ts`) were restored. Each test was run with
  `deno test --no-check -A --filter <name>`:
  - `worker/deno/tests/supply_chain_gate_test.ts::supply-chain-gate: a container build with no arm64 job fails with arm64-ci-build (Issue #6016)`:
    `FAILED` on the base files (`AssertionError: Values are not equal`), `ok` at
    the head.
  - `worker/deno/tests/container_arm64_build_6016_test.ts::findArm64BuildViolations - the committed workflow builds the arm64 image and checks its Node pin`:
    `FAILED` on the base files (the module has no `findArm64BuildViolations`
    export), `ok` at the head.
- **Red before the step-gate hardening, green after:** the five step-gate and
  `IMAGE_CHANGED` tests were added first and run against the validator at
  `b4829623`. All five `FAILED` (`12 passed | 5 failed`), because the validator
  then ignored a step's `if:` and the job's `IMAGE_CHANGED`. With
  `runsWhenImageChanged` and the `IMAGE_CHANGED` check added, the file gives
  `ok | 17 passed | 0 failed`. The standards review then named three more
  bypasses (no `needs: changes`, a `GITHUB_ENV` write, a `shell:` override) and
  a looser gate match than the `container` job's. Five more tests were added
  first and gave `17 passed | 5 failed`. With those checks added, the file gives
  `ok | 22 passed | 0 failed`. Its re-review named a step `env:` (`BASH_ENV`,
  `IMAGE`), job env and a job `container:`. Three more tests gave
  `22 passed | 3 failed` before the checks and `ok | 25 passed | 0 failed`
  after.
- **Existing tests:** none was edited. The first full gate run failed 8 tests in
  `worker/deno/tests/issue_5110_aws_emulator_workflow_test.ts`. That file edits
  `container-build.yml` at anchors that must occur once, and the new job
  repeated three of them. The arm64 job's text was made distinct instead: a
  `--tag` flag, a quoted `IMAGE_CHANGED` value and a different Deno step name.
  That file's tests were not changed, and all of them pass.
- **Targeted runs at the final head:** `deno test --no-check -A` over
  `issue_5110_aws_emulator_workflow_test.ts`,
  `container_arm64_build_6016_test.ts`, `supply_chain_gate_test.ts`,
  `container_manifest_test.ts`, `workflow_hardening_test.ts`,
  `container_build_probe_paths_test.ts` and `actions_lockfile_test.ts` gave
  `ok | 565 passed | 0 failed`. `actionlint` on the workflow printed nothing.
  `supply-chain-gate --repo ../..` reported `no findings`.
- **Full gate:** `timeout 1750 ./quality.sh < /dev/null` at `46a5d3ad` exited 0
  with `Result: PASSED (with skipped checks)`. Config integration and checkov
  were skipped by default, and checkov runs in CI. Deno tests took 1023.2s. It
  was not re-run after the step-gate hardening; the worker re-runs the quality
  gate before raising the pull request.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Automated manifest/Containerfile/.node-version consistency and
  checksum validation tests pass; exercise mismatch failure and the
  advisory-aware release-age policy. Both architectures build/verify through
  normal CI; record image digest and node --version from rebuilt images
  (>=24.24.0). Verify new Vi — evidence:
  `worker/deno/tests/container_arm64_build_6016_test.ts; worker/deno/tests/supply_chain_gate_test.ts; worker/deno/lib/container_manifest.ts::findArm64BuildViolations; .github/workflows/container-build.yml (arm64 job); docs/archive/pr-summaries/pr-summary-6016.md (amd64 image digest sha256:585faa38…, no`
  — reviewer: partial — reason: the arm64 image's digest and node --version from
  a CI run are not recorded yet, and the provider/tool smoke tests ran on amd64
  only, with no Gemini smoke test

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY, one owner per rule: arm64JobProblems and
  runsWhenImageChanged in container_manifest.ts copy the container job's checks
  from aws_emulator_workflow_check.ts instead of exporting one shared job-gate
  helper and calling it from both places. The copied checks are: the step gate
  env.IMAGE_CHANGED == ' — evidence:
  `worker/deno/lib/container_manifest.ts:1541` — reason: not fixed in this diff:
  these lines are new in this diff, so the fix belongs in this PR, not a
  follow-up issue. This turn could not change code, so the PR must not be raised
  until one shared helper is extracted and both checkers call it
- **clean** — Australian English in new identifiers and messages, TDD
  (container_arm64_build_6016_test.ts and supply_chain_gate_test.ts cover the
  new checks, including failure cases), errors fail loud (a workflow that cannot
  be parsed is reported as a violation), JSDoc on new exports, no secrets or
  live credentia
