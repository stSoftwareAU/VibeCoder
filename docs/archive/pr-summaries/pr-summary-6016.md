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
the `arm64-ci-build` rule. It reuses the `container` job's image-gate rules from
one owner in `worker/deno/lib/aws_emulator_workflow_check.ts`, and it reads the
build and verify steps as a fixed shape, so a step with an early `exit 0`, an
`if false` wrapper or a reported version assigned from the pin is refused rather
than passed. The summary also records the image evidence that #6027's own CI and
this PR's first arm64 CI run produced. The advisory exemption is still not
exercised for Node, and publishing waits for #6022. Part of #6016.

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
  its steps skip when no image-affecting path changed.
- **One owner for the image gate** (DRY). `aws_emulator_workflow_check.ts` now
  exports `imageGatedJobProblems` and `imageGatedStepProblems`, and both the
  `container` job's checker (`checkContainerBuildRunsAwsEmulator`) and the arm64
  validator call them. The job rules are: `needs: changes` and a sound `changes`
  job; a job `IMAGE_CHANGED` of exactly `${{ needs.changes.outputs.image }}`; an
  `IMAGE` string; no job `if:`, `continue-on-error` or `container:`; no job env
  that reaches a step's shell or docker (`BASH_ENV`, `ENV`, `SHELLOPTS`, `PATH`,
  `DOCKER_*`); and no step writing `GITHUB_ENV` or `GITHUB_PATH`. The step rules
  are: an `if:` absent or exactly `env.IMAGE_CHANGED == 'true'`, no `env:`, no
  `continue-on-error`, and an effective shell (step, job or workflow default,
  judged by the existing `effectiveShell`/`shellRunsBody`) that runs the body.
  The arm64 validator therefore no longer has its own copy, and its earlier
  disagreement with the `container` checker is gone: an explicit `bash` shell is
  accepted by both, and a shell that does not run the body (`cat {0}`,
  `bash -n {0}`) is refused by both. The one new rule the `container` checker
  gains is that its job may set no `container:`, which the arm64 job already
  required.
- **The build and verify steps are read as a fixed shape, not searched for as
  text.** A step that runs `docker` counts only when every line of its code, read
  with the existing `codeLines` helper (comments dropped, continuations joined,
  quoting it cannot follow refused), is one of: the strict-mode opener as the
  first line; the `docker build -f /tmp/Containerfile.stripped --tag "${IMAGE}"
container/` build; the exact `<tool>_pin` (from the manifest) and
  `<tool>_reported` (from `docker run --entrypoint <tool>`) assignments; an
  `echo` of plain text and `${name}` expansions; or an `if` on the exact
  comparison of the two (after both are assigned) whose body is only `echo` and
  `exit 1`. Any other line makes the step unread, which is a violation. This
  closes the bypasses the previous text matcher could not see: an early
  `exit 0`, an `if false; then … fi` or always-true wrapper, a `true` or `: `
  no-op, a `trap`, a `set +e`, and a `node_reported` assigned from the pin beside
  an unused probe. To fit `codeLines`, which refuses a command substitution
  inside double quotes, the image id is assigned first (`image_id=$(docker image
inspect …)`) and then echoed.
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

**arm64 image built from this PR's earlier head `1b0c64f8`**
(`container-build / container-arm64`, job `155705224861`, 2026-12-19, quoted
from the job log): `#15 1.700 v24.24.0` (the build-time check),
`arm64 node --version -> v24.24.0 (pinned 24.24.0)`,
`arm64 npm --version -> 12.2.1 (pinned 12.2.1)` and
`arm64 image id: sha256:356ba24ae3366b43f945cd2a3f7c9024f13d43fcf856418abeedce6402ef1d6a`.
This head changes the job's last line to assign the image id before echoing it;
the job re-runs on the pushed head.

The image is built in CI and never pushed; the digests above are of the CI
images, not published ones.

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
  exits 1 unless its `node --version` and `npm --version` equal the manifest
  pins. The supply-chain gate fails if the job, its build or its comparison is
  removed, commented out, short-circuited with `|| true`, made unreachable (an
  early `exit`, an `if false` or other wrapper) or fed from the pin, or if the
  job or a build or verify step can be skipped, tolerated or moved off bash by
  anything the shared image-gate owner refuses. Bypasses that remain, each
  needing a deliberate edit to the arm64 job that review would see: a `docker`
  shim installed by another step with sudo, and a `uses:` action that exports
  environment.
  - Out of scope: a change to `quality.yml` that stopped calling
    `container-build.yml`, which would remove every container check at once.
- **Issue numbers this diff adds as provenance:**
  - #6016: Security: update VibeCoder Node.js 24 runtime and container to
    patched 24.24.0 or later

## Test Plan

- Rewrote `worker/deno/tests/container_arm64_build_6016_test.ts` (29 tests). Each
  reads the committed `container-build.yml` or an edited copy, and each edited
  copy is checked to differ from the original:
  - The committed workflow gives no violation (allowed control).
  - Evasion table for the verification (each must be reported, and each names
    the unread step as well as the missing node and npm comparison): an early
    `exit 0`, a bare `exit`, `return 0`, `true`, `:`, `trap 'exit 0' EXIT`,
    `false || true`, `{ exit 0; }`, `set +e`, an `if true; then exit 0; fi`
    block and an `if false; then … fi` block, each inserted after the strict-mode
    line of the verify step and, separately, of the build step; an `exit 0`
    between the probes and the comparisons; the whole verification wrapped in
    `if false`, `if true` or `if [[ -z "${IMAGE}" ]]`; a `node_reported` assigned
    from the pin beside an unused probe; a comparison placed before its pin and
    probe; a verify step with no strict-mode opener; an `echo` redirected into a
    file, one with a command substitution or a backtick, and one with an unclosed
    quote.
  - Each probe (node and npm) commented out, short-circuited with `|| true` or
    replaced by `true`; each comparison block deleted; each comparison's
    `exit 1` replaced by `true`; the node comparison's `exit 1` deleted (only
    node is reported); the build short-circuited; no arm64 job; YAML that does
    not parse; documents that are not workflows (empty, a string, `jobs: 3`, a
    list).
  - Gate edits, each reported: a step `if: false`, a skip condition and a
    wrapped `${{ }}` gate on the build and verify steps; a job `if:`,
    `continue-on-error` or `container:`; `continue-on-error` and `env:` on a
    build or verify step; a constant `IMAGE_CHANGED`; no `needs: changes`; a
    `GITHUB_ENV` write; `BASH_ENV` in the job env; a step or job shell that does
    not run the body. An explicit `bash` on the step, as the job default, with
    `-e` or with `--noprofile --norc -eo pipefail` is accepted.
  - **Both production paths agree:** one test runs 20 gate configurations
    through both `findArm64BuildViolations` and
    `checkContainerBuildRunsAwsEmulator`, each applied to that checker's own job
    and step, and asserts the two give the same verdict. Allowed: an explicit
    `bash` on the step, as the job default and as the workflow default.
    Refused: a shell that does not run the body (`cat {0}`, `bash -n {0}`) on
    the step, the job and the workflow; a job `if:`, `continue-on-error` or
    `container:`; a step `continue-on-error`, `env:` and `if: false`; a
    `BASH_ENV` job env; a constant `IMAGE_CHANGED`; no `needs: changes`; a
    `GITHUB_ENV` write; an `if:` on the `changes` job; a workflow `env:`.
- `worker/deno/tests/supply_chain_gate_test.ts::supply-chain-gate: a container build with no arm64 job fails with arm64-ci-build (Issue #6016)`
  is unchanged: a workflow with only an `ubuntu-latest` job gives only
  `arm64-ci-build`, and the committed workflow gives none.
- **Red on the previous head, green at this head:** the rewritten test file was
  run with the previous head's `container_manifest.ts`,
  `aws_emulator_workflow_check.ts` and `container-build.yml` in a disposable
  copy: `FAILED | 7 passed | 22 failed`. The unreachable-code, `if false`
  wrapper and pin-assigned cases failed with `expected a violation, got a clean
pass` (the previous validator really did pass them), and the agreement test
  failed because the previous arm64 validator refused an explicit `bash` that
  the `container` checker accepts. At this head the file gives
  `ok | 29 passed | 0 failed`.
- **Existing tests:** none was edited or removed. `imageGateProblems` gained a
  job-id parameter and the `container` checker now calls the shared helpers, and
  `issue_5110_aws_emulator_workflow_test.ts` still gives `ok | 288 passed`.
  The one behaviour the `container` checker gains is a refusal of a job
  `container:` on job `container`; no existing test sets one.
- **Targeted runs at this head:** `deno test --no-check -A` over
  `container_arm64_build_6016_test.ts`, `issue_5110_aws_emulator_workflow_test.ts`,
  `supply_chain_gate_test.ts`, `container_manifest_test.ts`,
  `workflow_hardening_test.ts`, `container_build_probe_paths_test.ts`,
  `node_runtime_24_pin_6016_test.ts`, `container_image_change_filter_test.ts`,
  `gate_skip_drift_scanner_test.ts`, `toolchain_selfcheck_test.ts` and
  `container_image_provider_set_test.ts` gave `ok | 620 passed | 0 failed`.
  `deno fmt --check`, `deno lint` and `deno check` pass on the changed files,
  `markdownlint-cli2` gives `0 issues` on the two changed docs, and
  `supply-chain-gate --repo ../..` reported `no findings`.
- **Full gate:** not re-run at this head (it takes about 17 minutes of Deno tests
  alone); the last full `./quality.sh` run, at `46a5d3ad`, exited 0. CI runs the
  gate on the pushed head.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Automated manifest/Containerfile/.node-version consistency and
  checksum validation tests pass; exercise mismatch failure and the
  advisory-aware release-age policy. Both architectures build/verify through
  normal CI; record image digest and node --version from rebuilt images
  (>=24.24.0). — evidence:
  `worker/deno/tests/container_arm64_build_6016_test.ts`,
  `worker/deno/tests/supply_chain_gate_test.ts`,
  `worker/deno/lib/container_manifest.ts::findArm64BuildViolations`,
  `.github/workflows/container-build.yml` (the `container-arm64` job) and this
  summary's Evidence section (amd64 image `sha256:585faa38…`, arm64 image
  `sha256:356ba24a…`, `node --version` v24.24.0 on both) — reviewer: partial —
  reason: the provider and tool smoke tests ran on amd64 only, with no Gemini
  smoke test, and the advisory exemption is not extended to Node

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY, one owner per rule: the arm64 validator copied the
  `container` job's image-gate checks (the exact step gate, `needs: changes`, the
  `IMAGE_CHANGED` expression, job and step `continue-on-error`, env and shell
  rules) instead of calling one owner — evidence:
  `worker/deno/lib/aws_emulator_workflow_check.ts::imageGatedJobProblems` and
  `imageGatedStepProblems`, called from `checkContainerBuildRunsAwsEmulator` and
  from `worker/deno/lib/container_manifest.ts::arm64JobProblems` — reason: fixed
  in this diff: both checkers now call the one pair of helpers, the arm64
  validator's own copies (`runsWhenImageChanged`, the default-shell, env and
  `GITHUB_ENV` checks) are gone, and a test runs 20 configurations through both
  checkers and asserts they agree
- **violation** — Writing a gate over text, fail closed: the arm64 rule matched
  lines as text, so code made unreachable inside a counted step (an early
  `exit 0`, an `if false` wrapper) or a reported version assigned from the pin
  passed — evidence: `worker/deno/lib/container_manifest.ts::arm64BodyFacts` —
  reason: fixed in this diff: the build and verify steps are read with
  `codeLines` as a fixed shape, and any other line makes the step unread, which
  is a violation; the evasion table in `container_arm64_build_6016_test.ts`
  covers each variant
- **clean** — Australian English in new identifiers and messages, TDD (the
  rewritten test file and the gate test cover the new checks, with the failure
  cases red on the previous head), errors fail loud (a workflow that cannot be
  parsed or read is reported as a violation), JSDoc on new exports, no secrets
  or live credentials, and docs (`docs/CONTAINER.md`,
  `docs/SUPPLY-CHAIN-GATE.md`) updated with the code
