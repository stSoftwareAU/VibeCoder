# PR Summary — Issue #6016: advisory-aware release age for the Node pin, and a Gemini smoke test on arm64

## Summary

PRs #6027 and #6028 (both merged) raised the container's Node.js runtime to
24.24.0, added the pin, checksum and drift tests, and added an arm64 CI build
that checks `node --version` and `npm --version`. This follow-up closes two of
the gaps the #6028 review left open:

- **The advisory-aware release-age policy now applies to the Node pin.** No
  advisory feed covers the Node runtime, so the `node` toolchain in
  `container/tools.json` now records its `publishedAt` and an `advisories`
  array. Each advisory records its id, URL, CVEs, `affected` and `fixed`
  versions. A new supply-chain gate rule, `node-release-age`
  (`findNodeReleaseAgeGaps` in `worker/deno/lib/supply_chain_gate.ts`), admits a
  Node pin still inside the 24-hour window only when a well-formed advisory
  names that exact version as its fix (SECURITY.md, Issue #5878). It refuses a
  pin below a recorded fixed version on the same major line. A missing or
  non-strict publish time, a missing `advisories` key or a malformed advisory
  fails closed.
- **A CI step smoke-tests the Gemini CLI provider on arm64.** It ran in this
  PR's CI on head `0ed9bac3` and passed (see Evidence). The `container-arm64` job now installs
  Gemini with its real fragment (`container/providers/gemini.sh`,
  checksum-verified) in a throwaway container from the built image, on the
  image's own Node, with no credentials. It fails unless `gemini --version`
  contains the pin. The `arm64-ci-build` rule (`findArm64BuildViolations` in
  `worker/deno/lib/container_manifest.ts`) now requires that step, read as a
  fixed shape like the node and npm checks.

Both architectures' rebuilt 24.24.0 images (the arm64 image id and the amd64
manifest digests), `node --version` and the markdown-lint runtime are recorded
below. They come from the CI run of #6028, whose tree is this branch's base. This
head's own arm64 job (run 50478850180, head `0ed9bac3`) also built the image,
reported Node v24.24.0 and npm 12.2.1, and passed the new Gemini step with
`0.68.0`. The fragment the Gemini step runs was also run by hand on an arm64
host with Node v24.24.0 and no credentials. Publishing waits for #6022.

## Spec

### Intent and Rationale

- The issue asks the tests to "exercise ... the advisory-aware release-age
  policy". Until now the Node pin was raised by hand and nothing applied that
  policy to it. The existing exemption (`quarantine_exemption.ts`) reads only
  npm and crates.io advisories.
- A reviewed, structured record in the manifest is the smallest place the rule
  can run on every PR. It sits beside the checksums, which are hand-recorded and
  reviewed the same way. The gate rule reuses the one owner of the age
  comparison (`clearsMinimumAge`, `DEFAULT_TOOL_QUARANTINE_HOURS`) and the
  existing `parseSemver`/`compareSemver`.
- The issue names Gemini among the providers to smoke-test, but the default
  image installs Claude only. Running the real fragment inside the built image
  tests Gemini on the pinned Node without a second full image build. Doing it in
  the arm64 job also adds the arm64 provider smoke test that was missing.

### Essential Design Decisions

- **Exemption only on an exact match.** A young pin is exempt only when a
  well-formed advisory's `fixed` equals the pin exactly. An advisory naming a
  different version never exempts, so unrelated young routine bumps still wait,
  as the owner clarification requires. A malformed advisory record grants no
  exemption.
- **Fail closed on the hand-typed fields.** `publishedAt` must be a strict UTC
  `YYYY-MM-DDTHH:MM:SSZ` timestamp naming a real date, so `"2026"` or
  `"Dec 9 2026"` is refused, never read as an old date. `advisories` is
  required: an array, empty when none applies. The `affected` field is
  shape-checked only; the floor and the exemption use `fixed`.
- **The floor is per major line.** An advisory whose `fixed` is on another major
  (for example a Node 26 fix) sets no floor for a 24.x pin. This keeps the
  issue's separate Node 26 JSON vulnerability apart from the 24.x pin.
- **The Gemini comparison is a contains match**, the same as `gemini.sh` and the
  amd64 provider check. Node and npm keep their exact comparisons. The throwaway
  container runs as root only so the fragment can write `/usr/local`; the source
  mount is read-only.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@b20346565e09 — since
  2026-12-18T21:39:54Z (issue opened). The worker's own check was unverified, so
  I listed the commits myself with
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-18T21:39:54Z&path=<file>"`.
  `container/tools.json`, `container/Containerfile` and `.node-version` each
  show only `6c3cf2fc57` (#6027, this issue's first PR), and `INTENT.md` shows
  none. #6028 (`b2034656`) also merged for this issue. Classification:
  **partially superseded**. #6027 and #6028 delivered the pin, checksums,
  consistency tests and the arm64 node/npm build; this PR implements the
  remainder.
- The advisory's CVE ids and the 24.24.0 publish time (`2026-12-09T08:56:39Z`)
  are copied from the `node` entry's existing notes and
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts` (`SIGNED_NODE_RELEASES`),
  both recorded by #6027. `nodejs.org` is unreachable from this run, so they
  were not re-read upstream.
- The defined `spec-reviewer` and `standards-reviewer` agents returned
  `You've reached your Fable limit` (HTTP 429). Both reviews ran as
  general-purpose Opus sub-agents with the same brief and only the diff (plus
  the issue body or `CODING-STANDARDS.md`).
- This sandbox is an arm64 host (`uname -m` = `aarch64`) with Node v24.24.0 but
  no Docker, so it could not run the new workflow step. That step ran in this
  PR's CI instead (see Evidence). The fragment it runs was also run here by hand.
- `git diff e0b095f8 b2034656` is empty: #6028's CI-tested head and its merge,
  this branch's base, have the same tree. Against that base, this branch changes
  only one image input, `container/tools.json`. The `node` entry gains
  `publishedAt` and `advisories`; no version or checksum changes. So this head's
  image digests will differ from #6028's, but its Node binary will not.

## Evidence

Gate rule, workflow and manifest change; no UI file is touched.

- `worker/deno/tests/node_release_age_advisory_6016_test.ts::node-release-age - a young routine bump with no advisory waits for the window, and clears at 24 hours`
- `worker/deno/tests/node_release_age_advisory_6016_test.ts::node-release-age - a young security fix whose advisory names the pin exactly is admitted`
- `worker/deno/tests/container_arm64_build_6016_test.ts::findArm64BuildViolations - the committed workflow smoke-tests the Gemini CLI provider`

**Red on base, green at head.** I added a disposable worktree at `origin/main`,
copied in this branch's two test files, and ran the first and third tests above
with `deno test --no-check -A --filter`:

- With the base files, both failed (`FAILED | 0 passed | 1 failed`). Base has no
  `findNodeReleaseAgeGaps`, and its arm64 job has no Gemini step.
- At this head, both pass (`ok | 1 passed | 0 failed`).

**Rebuilt images on both architectures.** These lines come from #6028's CI run
[50470247504](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50470247504)
(head `e0b095f8`; every job that ran passed, and two conditional jobs were
skipped). I read the job logs with
`gh api repos/stSoftwareAU/VibeCoder/actions/jobs/<id>/logs`.

| Job                               | Record                                                                                                                                                                                                                                                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `container-arm64` (155729596418)  | image id `sha256:f6abb00ad120616b9fdb7196f611178395145c41ed79724ffcefaf87f9ef88a2`; `arm64 node --version -> v24.24.0 (pinned 24.24.0)`; `arm64 npm --version -> 12.2.1`                                                                                                                                                |
| `container-arm64` build steps     | `[claude] Installed 2.1.322`; `markdownlint-cli2 v0.24.1`; `graft native modules ok: tree-sitter …`; `headless Chromium launched from /usr/local/bin/chromium` (synthetic `<h1>baked</h1>` page)                                                                                                                        |
| `container` (amd64, 155729596503) | manifest `sha256:0267d779c687edecb605bd57810e87fa0a810dfb71d05a81481c7675c2d98c53`, manifest list `sha256:daa8d1ecd8ed21c50349c8a1e2b6aa0b6a85504cd881624bb6c8b0ec9dd38c46`; `node: node --version -> v24.24.0`; `npm: 12.2.1`; `markdownlint-cli2 v0.24.1`; `graft: 0.25.0`; `claude: claude -> 2.1.322 (Claude Code)` |
| `markdown-lint` (155729448084)    | `Resolved .node-version as 24.24.0`; `node: v24.24.0`; `markdownlint-cli2 v0.24.1 (markdownlint v0.42.1)`                                                                                                                                                                                                               |

**This head's arm64 job, including the new Gemini step.** Run
[50478850180](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50478850180),
job `container-arm64` (155756417873), head `0ed9bac3`, passed. I read the job log
with `gh api repos/stSoftwareAU/VibeCoder/actions/jobs/155756417873/logs`:

- `writing image sha256:9dd6339e68079c53cca266f0ff1ef717e4b3f8b1f5750d1bc7f2b31f75c5c804`
- `arm64 node --version -> v24.24.0 (pinned 24.24.0)`
- `arm64 npm --version -> 12.2.1 (pinned 12.2.1)`
- `arm64 gemini --version -> 0.68.0 (pinned 0.68.0)`, from the new step run on
  the pinned Node with no credentials.

The amd64 `container` job of that run had not finished when this was written, so
the amd64 digests above remain #6028's. The next commit changes only this
summary, which is not an image input.

**The Gemini fragment run by hand on arm64 with no credentials.** The host is
`aarch64` with Node `v24.24.0` (`process.arch` `arm64`). I ran
`container/providers/gemini.sh` with only `INSTALL_DIR` and the launcher path
moved from `/usr/local` to a temp directory; the `sed` diff touches lines 39,
101, 106 and 109 only. It ran under `env -i`, with only `PATH`, an empty `HOME`,
the egress proxy and `AGENT_PROVIDER_MANIFEST=container/tools.json`:

- `[gemini] Installing gemini 0.68.0 for arm64`, then `gemini-cli.tgz: OK` (the
  checksum from `container/tools.json`), then
  `[gemini] Installed gemini 0.68.0`. The fragment exited 0.
- `gemini --version` gave `0.68.0`, which contains the pin.
- A synthetic prompt, `gemini -p "synthetic smoke input"`, exited 41 with
  `Please set an Auth method … GEMINI_API_KEY, GOOGLE_GENAI_USE_VERTEXAI, GOOGLE_GENAI_USE_GCA`.
  With no credentials, it fails cleanly at the auth check and does not crash.

```mermaid
flowchart LR
    M["container/tools.json<br/>node 24.24.0<br/>publishedAt + advisories"] --> R{"node-release-age"}
    R -- "older than 24h" --> P["pass"]
    R -- "inside 24h and an advisory<br/>fixes exactly this pin" --> P
    R -- "inside 24h, no exact advisory<br/>or pin below a same-major fix<br/>or loose/missing fields" --> F["finding: CI fails"]
    W["container-arm64 job"] --> G["gemini.sh in the built image<br/>(checksum-verified, no credentials)"]
    G --> V{"gemini --version<br/>contains pin?"}
    V -- no --> X["exit 1"]
    A["arm64-ci-build rule"] -. "requires the step's exact shape" .-> W
```

- **Original trigger closed:** the trigger is a Node pin that stays on, or moves
  to, a vulnerable or unvetted runtime. A pin below the recorded 24.24.0 fix now
  fails `node-release-age` in CI. A young pin is admitted only through an exact
  advisory match. The arm64 image's Gemini CLI must start on the pinned Node and
  report its pin. There is no trivial bypass: deleting `publishedAt` or
  `advisories`, loosening the timestamp, mistyping an advisory field, or editing
  out, commenting out or short-circuiting the Gemini step each produces a
  finding (each case has a test). Two bypasses remain, and each needs a reviewed
  manifest edit: a false hand-entered publish time or advisory record, and
  removing the `node` toolchain entirely.
- **Issue numbers this diff adds as provenance:**
  - #6016: Security: update VibeCoder Node.js 24 runtime and container to
    patched 24.24.0 or later
  - #5878: Security fixes skip the 24h dependency quarantine; only routine bumps
    wait
  - #2097, #4107 and #475 appear only because the `node` entry's `notes` line in
    `container/tools.json` was rewritten; that text is unchanged from base.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Automated manifest/Containerfile/.node-version consistency and
  checksum validation tests pass; exercise mismatch failure and the
  advisory-aware release-age policy. Both architectures build/verify through
  normal CI; record image digest and `node --version` from rebuilt images
  (>=24.24.0). Verify new VibeCoder markdown-lint CI runtime and run relevant
  provider/tool smoke tests with synthetic inputs, no live credentials. —
  evidence:
  `worker/deno/tests/node_release_age_advisory_6016_test.ts::node-release-age - a young routine bump with no advisory waits for the window, and clears at 24 hours`,
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts::findContainerfileViolations - reports a Node version or checksum ARG that drifts from the manifest`,
  `worker/deno/tests/container_arm64_build_6016_test.ts::findArm64BuildViolations - the committed workflow smoke-tests the Gemini CLI provider`,
  #6028 CI run 50470247504: arm64 image id `sha256:f6abb00a…88a2` and amd64
  manifest `sha256:0267d779…8c53`, both `node --version -> v24.24.0`;
  markdown-lint `node: v24.24.0`; build-time smoke of claude, markdownlint-cli2,
  Graft and headless Chromium on a synthetic page on both architectures. Also
  the Gemini fragment run by hand on arm64 Node v24.24.0 with no credentials:
  checksum `OK`, `0.68.0`, and a synthetic prompt exits 41 at the auth check
  (all under Evidence). This head's arm64 job also ran the new Gemini step:
  image id `sha256:9dd6339e…5c804`, `v24.24.0`, `0.68.0` — reviewer: met. The
  reviewer re-ran the tests and the Gemini fragment and checked the CI lines
  against freshly fetched job logs. #6028's tree equals this branch's base, and
  this head leaves the Node version and checksums unchanged.
- **unrequested** — `ARM64_TOOLS` in `container_manifest.ts` becomes a per-tool
  table (pin line, probe line, exact or contains comparison) — reviewer:
  unrequested — reason: generalises the existing reader so the Gemini check
  reuses it instead of copying it.
- **unrequested** — `stepRange` in `container_arm64_build_6016_test.ts` also
  ends a step at an indented comment line — reviewer: unrequested — reason: test
  scaffolding needed because the commented Gemini step now follows the Node
  verify step; no assertion changed.
- **unrequested** — `GateOptions.now` clock option — reviewer: unrequested —
  reason: lets tests drive the release-age rule through `runSupplyChainGate`
  deterministically; production passes the current time.
- **unrequested** — rows and paragraphs in `SECURITY.md`, `docs/CONTAINER.md`
  and `docs/SUPPLY-CHAIN-GATE.md` — reviewer: unrequested — reason: the docs
  owed for the new rule and CI step.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Fail Loud / a gate never passes input it cannot read: a loose
  `publishedAt` (`"2026"`, `"Dec 9 2026"`) parsed as an old date and cleared the
  window — evidence: `worker/deno/lib/supply_chain_gate.ts:1506` — reason: fixed
  in this diff
- **violation** — Every outcome of a branch needs a test: no test showed that a
  malformed advisory grants no exemption, and the empty `id`, `http://` URL,
  empty `affected` and non-plain pin refusals were untested — evidence:
  `worker/deno/tests/node_release_age_advisory_6016_test.ts:245` — reason: fixed
  in this diff
- **violation** — A Code Change Owes a Docs Change: SECURITY.md said the rule
  refuses "any pin below a recorded fixed version", but the floor is per major
  line — evidence: `SECURITY.md:198` — reason: fixed in this diff
- **violation** — Fail Loud: a missing `advisories` key passed silently, and the
  docs said it fails — evidence: `docs/SUPPLY-CHAIN-GATE.md:45` — reason: fixed
  in this diff
- **clean** — the Gemini lines in the arm64 shape reader and their evasion
  tests; fail-closed parsing; the workflow step (strict mode, no secrets,
  read-only mount, `contents: read`). Review-enforced rules checked: DRY with
  one owner per rule (`clearsMinimumAge`, `compareSemver`, `parseSemver` and
  `arm64PinLine` reused), Avoid over-engineering, Change every copy of a twinned
  rule (header, docs table, CONTAINER.md, `tools.json` notes), Replacing a rule
  deletes the old one (the old `ARM64_TOOLS` array is gone), and Name the owner.
  The changed existing test still fails if its check is broken.

## Test Plan

- **New:** `worker/deno/tests/node_release_age_advisory_6016_test.ts`, 17 tests:
  - the committed manifest at its own `publishedAt` + 25 hours (control)
  - a young routine bump that waits, and clears at 24 hours
  - a young exact-fix exemption
  - a different-version advisory that does not exempt
  - a pin below the committed advisory fix, naming the advisory and 24.24.0
  - a later-major advisory that sets no floor
  - a missing publish time, an unparseable one, and the strict-timestamp
    refusals (`"2026"`, `"1"`, `"Dec 9 2026"`, date-only, month 13, Feb 30, an
    offset and a fractional form), with the strict form accepted
  - `advisories` given as an object, and the key missing (an empty array is
    accepted)
  - a non-plain pin (`24.24.0-rc.1`), with the plain pin accepted
  - for each of an empty `id`, an `http://` URL, an empty `affected` and a
    missing `fixed`: on a young pin, both the shape finding and the window
    finding (no exemption), with the legal record admitted
  - a manifest that does not parse

  Result at head: `ok | 17 passed | 0 failed`.
- **Extended:** `worker/deno/tests/container_arm64_build_6016_test.ts`, 39 tests
  (10 new):
  - the committed workflow smoke-tests Gemini
  - the step deleted
  - the probe commented out
  - a probe that skips the fragment
  - `exit 1` replaced by `true`
  - the comparison deleted
  - the pin read from `.toolchains` or compared exactly
  - the comparison before the probe
  - an early `exit 0`
  - `if: false`

  Each edited copy is asserted to differ from the original. `stepRange` now also
  stops at an indented comment line. No existing expectation changed, and the
  node and npm messages are word-for-word the same. Result at head:
  `ok | 39 passed | 0 failed`.
- **`worker/deno/tests/supply_chain_gate_test.ts`:**
  - New: `runSupplyChainGate` with a young node and no advisory gives a
    `node-release-age` finding; the same tree with an advisory naming the pin
    gives none.
  - Edited fixture only: the existing `node-version-drift` test's node toolchain
    gains `publishedAt` and `advisories: []`, because the contract now requires
    them. Its assertion (exactly `["node-version-drift"]`, and the matching tree
    clean) is unchanged and still fails if the drift check breaks.
- **Targeted runs at head:** `deno test --no-check -A` over the three files
  above plus `node_runtime_24_pin_6016_test.ts`, `container_manifest_test.ts`
  and `issue_5110_aws_emulator_workflow_test.ts` gave
  `ok | 560 passed | 0 failed`.
  `deno run -A mod.ts supply-chain-gate --repo ../..` reported `no findings`.
  `actionlint` on `container-build.yml` exited 0.
- **Full gate:** `./quality.sh < /dev/null` at the head's code (`355fe76e`)
  exited 0 with `Result: PASSED (with skipped checks)`. Config integration and
  checkov are skipped by default.
- **Re-run for the acceptance-criteria retry:** `deno test --no-check -A` over
  `node_release_age_advisory_6016_test.ts`,
  `container_arm64_build_6016_test.ts`, `supply_chain_gate_test.ts`,
  `node_runtime_24_pin_6016_test.ts` and `container_manifest_test.ts` gave
  `ok | 272 passed | 0 failed`. `supply-chain-gate` again reported
  `no findings`.
- **Run by hand on arm64:** the Gemini fragment on Node v24.24.0 with no
  credentials (see Evidence).
- **Not run here:** the Gemini CI step itself, because this sandbox has no
  Docker. It ran and passed in this PR's CI (see Evidence).
