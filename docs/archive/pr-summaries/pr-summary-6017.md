# PR Summary — Issue #6017: Rust CI/container parity and cargo-audit 0.23.0

## Summary

`cargo-audit.yml` and `cargo-upgrade.yml` installed a floating `stable` Rust,
while the container pins 1.99.1. Both now read the `rust` toolchain version from
`container/tools.json` in a fail-loud `jq -er` step and pass it to
`dtolnay/rust-toolchain`, so CI and the worker image install the same Rust.

- A new drift rule in `worker/deno/tests/ci_container_parity_6017_test.ts` fails
  any committed workflow whose `dtolnay/rust-toolchain` step names another
  toolchain, names none, or reads a step output that does not come from the
  manifest in the same job. It reports any `rustup` mention or other Rust
  installer action as unchecked (fail closed).
- Rust stays at 1.99.1, the newest 1.99 point release. Stable 1.100.1 was
  installed and run against the fleet's clippy gates and is held: it fails
  NEAT-AI-Discovery and NEAT-AI-Lamarck, which pass on 1.99.1. The evidence is
  recorded in the manifest notes and `docs/CONTAINER.md`.
- cargo-audit, a CI-only tool, moves from 0.22.2 to 0.23.0 in both the committed
  `cargo-audit.yml` and the fleet template constant.

This builds on #6030 (nine component refreshes, the Action catalogue
reconciliation, the first drift test) and #6031 (pinned PowerShell in CI). This
is the independently mergeable Rust CI/container parity increment allowed by
#6017. It does not complete the full tool refresh: the remaining component
audit, provider smoke tests, fleet-template parity and image verification stay
on that issue.

Part of #6017.

## Spec

### Intent and Rationale

- The issue says: "cargo-audit.yml and cargo-upgrade.yml use conditional
  floating Rust stable … align comparable Rust/clippy toolchain invocations with
  the container's supported version". Reading the manifest rather than restating
  `1.99.1` follows "Prefer single source over fragile repeated literals".
- The issue says Rust should go to the "latest compatible eligible version" and
  to "validate real fleet clippy gates against the new compiler rather than
  dropping warnings". The fleet gates were run, and 1.100.1 is not compatible
  with them, so the pin is held rather than raised.

### Essential Design Decisions

- The Rust hold is evidence-based and bounded. Remaining upgrade work: fix
  NEAT-AI-Discovery (`map_unwrap_or` ×6, `redundant_clone` ×4, `needless_bool`)
  and NEAT-AI-Lamarck (`needless_range_loop`), then raise the fleet
  `rust-toolchain.toml` pins and this pin together. Those crates are not
  declared dependencies of this repository, so nothing is pushed to them.
- The fleet templates in `worker/deno/lib/workflow_definitions.ts` still pass
  `toolchain: stable` explicitly. A repository's `rust-toolchain.toml` does not
  make that action input pinned. Fleet-template parity remains work for #6017;
  this increment changes the two workflows in VibeCoder itself.
- The drift rule fails closed: any `rustup` mention (even in a step `name:`) or
  non-dtolnay Rust installer action is a finding, because the rule cannot read
  the toolchain those lines would install.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@a7408b6904a9 — since
  2026-12-18T21:43:53Z (issue opened) — 2 overlapping, 0 cited by an owner, 2
  delivered by this issue. Classification: **partially superseded**. #6027 and
  #6029 delivered the Node pin (owned by #6016), and #6030 and #6031 are this
  issue's earlier increments. Nothing listed contradicts this change. The record
  was INCOMPLETE for `cargo-audit.yml` and `cargo-upgrade.yml`, so I listed
  their commits myself. Before this branch both still read `toolchain: stable`
  (`git show origin/main:.github/workflows/cargo-audit.yml`).
- Rust 1.100.1: channel date 2026-11-27. The six component checksums (rust,
  rustfmt, clippy × amd64/arm64) agree between `channel-rust-stable.toml` and
  the published `.sha256` files. The aarch64 set was downloaded, verified and
  installed on this host. 1.99.1 is the version in `channel-rust-1.99.toml`
  (2026-10-13).
- Fleet clippy run (aarch64,
  `cargo clippy -q --workspace --all-targets
  --all-features -- -D warnings`,
  plus each repository's extra `-D` lints): on 1.100.1, NEAT-AI-core, -scorer,
  -Backpropagation and -Forests pass, while -Discovery and -Lamarck exit 101. On
  1.99.1, -Discovery and -Lamarck exit 0. FLEET-GTC, FLEET-taxation and
  FLEET-validation are not reachable as `stSoftwareAU/*` repositories from this
  host, so they were not run. The NEAT-AI-Forests clone has `channel = "1.99.0"`
  and `rust-version = "1.99"`.
- cargo-audit 0.23.0: published on crates.io 2026-11-10, not yanked, MSRV 1.88.
  It builds with `cargo install --locked` on 1.99.1. Against NEAT-AI-core's
  lockfile it exits 0. Against a lockfile with smallvec 1.6.0 it reports
  RUSTSEC-2021-0003 and exits 1, with the same JSON paths as
  `worker/deno/tests/fixtures/cargo_audit/vulnerable_smallvec.json` (apart from
  the fixture-only checksum and database fields). cargo-edit 0.13.14
  (2026-10-21) is already the newest release, so it is unchanged.

## Evidence

Backend/CI change, so no UI evidence applies.

```mermaid
flowchart LR
    M["container/tools.json<br/>rust 1.99.1 + sha256"] --> F[container/toolchains/rust.sh]
    F --> C[Container image]
    M --> R["cargo-audit.yml / cargo-upgrade.yml<br/>jq -er reader step"]
    R --> D["dtolnay/rust-toolchain<br/>toolchain: steps.rust.outputs.version"]
    T["ci_container_parity_6017_test.ts<br/>rustToolchainDrift"] -. fails on drift .-> D
```

### CI/worker parity (head of this PR)

| Tool or action    | Container / catalogue | CI                                                                                                                          | Drift guarded by                                                                                      |
| ----------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Rust              | 1.99.1                | `cargo-audit.yml` and `cargo-upgrade.yml` read 1.99.1 from the manifest; `container-build.yml` runs clippy inside the image | `worker/deno/tests/ci_container_parity_6017_test.ts` (this PR)                                        |
| cargo-audit       | not in the container  | `cargo-audit.yml` 0.23.0, template constant 0.23.0                                                                          | `worker/deno/tests/issue_4683_cargo_install_pins_test.ts` (existing)                                  |
| cargo-edit        | not in the container  | `cargo-upgrade.yml` 0.13.14 (newest release)                                                                                | `worker/deno/tests/issue_4683_cargo_install_pins_test.ts` (existing)                                  |
| pwsh              | 7.6.11                | `validate-scripts.yml` installs 7.6.11 through the same fragment and sha256                                                 | `worker/deno/tests/ci_container_parity_6017_test.ts` (#6031)                                          |
| shellcheck        | 0.11.0                | `validate-scripts.yml` 0.11.0, same amd64 sha256                                                                            | `worker/deno/tests/workflow_definitions_test.ts` (existing)                                           |
| actionlint        | 1.7.12                | `validate-scripts.yml` 1.7.12, same amd64 sha256                                                                            | `worker/deno/tests/ci_container_parity_6017_test.ts` (#6030)                                          |
| markdownlint-cli2 | 0.24.2                | `markdown-lint.yml` `@0.24.2`                                                                                               | `worker/deno/tests/ci_container_parity_6017_test.ts` (#6030)                                          |
| gitleaks          | 8.30.1                | `gitleaks.yml` 8.30.1, same sha256                                                                                          | `worker/deno/tests/container_manifest_test.ts` (existing)                                             |
| semgrep           | 1.182.1 wheel         | image tag 1.182.1 (different artefact, same version)                                                                        | `worker/deno/tests/container_manifest_test.ts`, `worker/deno/tests/pinned_actions_test.ts` (existing) |
| shared Actions    | `PINNED_ACTIONS`      | every workflow under `.github/workflows/`                                                                                   | `worker/deno/tests/ci_container_parity_6017_test.ts` (#6030)                                          |
| npm               | 12.2.3                | npm bundled with setup-node                                                                                                 | Outstanding: the effective bundled version must be verified and aligned under #6017                   |
| Rust (fleet)      | 1.99.1                | generated fleet templates still explicitly request `toolchain: stable`                                                      | Outstanding: fleet-template parity remains under #6017                                                |

### Audit of the components this PR touches

| Component   | Before  | After   | Published  | Source                    | Provenance / reason                                                                    |
| ----------- | ------- | ------- | ---------- | ------------------------- | -------------------------------------------------------------------------------------- |
| Rust        | 1.99.1  | 1.99.1  | 2026-10-13 | static.rust-lang.org/dist | Unchanged: 1.100.1 (2026-11-27) fails two fleet clippy gates; see Undiscoverable Facts |
| cargo-audit | 0.22.2  | 0.23.0  | 2026-11-10 | crates.io                 | `--locked` build from the crate's lockfile; no advisory exemption used                 |
| cargo-edit  | 0.13.14 | 0.13.14 | 2026-10-21 | crates.io                 | Unchanged: newest release                                                              |

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Provide complete before/after audit of every manifest component,
  optional provider, base image, OS package and extra versioned ARG — evidence:
  the audit table above, and #6030's table in this file's history — reviewer:
  partial — reason: this PR audits Rust, cargo-audit and cargo-edit. Publication
  data for the image digests, the sudo package and AWS Emulator is still
  unknown, because their hosts refuse connections from this sandbox.
- **partial** — Update manifest invariants, every version fixture and associated
  dependency pin, exercise regression tests including real parser/protocol/tool
  smoke cases. Verify no stale tool/binary survives cached build layers. —
  evidence: `worker/deno/lib/workflow_definitions.ts`,
  `.github/workflows/cargo-audit.yml` — reviewer: partial — reason: these
  components still need upgrades: Codex, Claude/DeepSeek, Gemini, Playwright,
  cargo-deny, graft, Semgrep, Floci, AWS CLI/Emulator, the Ruby base, sudo, and
  Rust once the fleet crates are fixed. The provider parser smoke checks and the
  cached-layer check are not done.
- **missing** — Fresh container build and version/integrity smoke tests on both
  architectures with all supported provider variants — reviewer: missing —
  reason: external: this host has no podman or docker, and the base-image
  registries refuse connections. The `container-build.yml` CI job on this PR's
  head builds the image.
- **missing** — Report PRs, image digests and actual built tool versions. Do not
  claim upgrade deployed before release/rollout is verified. — reviewer: missing
  — reason: no image was built here, so there are no digests or built versions.
  Nothing here claims a deployment.
- **partial** — a real drift test fails when any shared CI/container version or
  same-artifact checksum disagrees (or a shared Action SHA in local workflows
  differs from the catalogue fallback), and passes with correct pins — evidence:
  `worker/deno/tests/ci_container_parity_6017_test.ts::ci parity - live workflows install the container's pinned Rust toolchain (Issue #6017)`
  — reviewer: partial — reason: Rust, pwsh, actionlint, markdownlint-cli2 and
  the Actions are guarded here, and existing tests guard shellcheck, gitleaks,
  semgrep and cargo-audit. The component upgrades listed above will each need
  their own pins checked as they land.
- **partial** — Provide a CI/worker parity table with verified versions, checks
  and deliberate differences. — evidence: the CI/worker parity table above —
  reviewer: missing — reason: the reviewer judged only the diff, not this
  summary. The table now records the shared Rust source in VibeCoder's own CI
  and the fleet templates' `stable` as outstanding. It stays partial while
  components are still being upgraded.
- **met** — cargo-audit.yml and cargo-upgrade.yml use conditional floating Rust
  stable (no root Cargo.lock today); align comparable Rust/clippy toolchain
  invocations with the container's supported version or record a specific,
  tested reason for intentional compatibility-matrix differences — evidence:
  `.github/workflows/cargo-audit.yml`, `.github/workflows/cargo-upgrade.yml`,
  `worker/deno/tests/ci_container_parity_6017_test.ts::ci parity - live workflows install the container's pinned Rust toolchain (Issue #6017)`
  — reviewer: met
- **partial** — Audit CI-only tools (including zizmor, TruffleHog, cargo-audit,
  cargo-edit, Checkov, Trivy, CodeQL) and update to current eligible safe
  versions — evidence: `.github/workflows/cargo-audit.yml`,
  `worker/deno/lib/workflow_definitions.ts` — reviewer: partial — reason:
  cargo-audit moves to 0.23.0 and cargo-edit is already the newest (both
  recorded in the audit table). zizmor, TruffleHog, Checkov, Trivy and CodeQL
  are not audited yet.
- **unrequested** — the NEAT-AI-Forests correction in `docs/CONTAINER.md` and
  the rust `notes` — reviewer: unrequested — reason: the sentences this PR
  rewrites listed Forests' 1.99.0 pin as an open PR. Its default branch now pins
  `channel = "1.99.0"` and `rust-version = "1.99"` (checked from a clone for
  this PR), so leaving it would keep a false line in a sentence the diff edits.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Writing a gate over text: the `rustup` check was a substring
  match that missed continued lines, double spaces, `toolchain add`,
  `override set` and the `sh.rustup.rs` installer — evidence:
  `worker/deno/tests/ci_container_parity_6017_test.ts` — reason: fixed in this
  diff. Any `rustup` mention or non-dtolnay Rust installer action is now
  reported fail-closed, with one evasion test per variant.
- **violation** — Writing a gate over text: the reader check accepted any
  `version=` write and any earlier `id:` in the file, including another job —
  evidence: `worker/deno/tests/ci_container_parity_6017_test.ts` — reason: fixed
  in this diff. The exact write line is required, the search is limited to the
  step's own job, and both evasions are tested.
- **violation** — Writing a gate over text / Every outcome of a branch you add
  needs a test: there were no tests for the `- name:`-before-`uses:` layout, a
  multi-line comment block, or an empty `toolchain:` value — evidence:
  `worker/deno/tests/ci_container_parity_6017_test.ts` — reason: fixed in this
  diff, each with an exact-findings test.
- **clean** — Workflow behaviour change has validator coverage (the live test
  plus negative fixtures); `strict-mode` (`set -euo pipefail` in the reader
  step); `action-pins` unchanged; the cargo-audit lock-step test
  (`worker/deno/tests/issue_4683_cargo_install_pins_test.ts`) still goes red
  when one side moves alone; no existing test expectation changed; hostile
  50,000-space input; Australian English. Review-enforced rules checked: Check
  where you insert, the docs sweep for the old value, documentation-drift tests
  (none added), dummy and "how" tests.

## Test Plan

- `worker/deno/tests/ci_container_parity_6017_test.ts` — Rust toolchain rule
  fixture tests (floating, quoted and mismatched toolchains; no toolchain; empty
  and comment-only toolchain values; missing, wrong-id, wrong-write,
  later-placed, other-job and `continue-on-error` reader steps; commented-out
  pins; the `- name:` layout; a comment block; six rustup and installer-action
  evasions; a rustup mention in `name:`; a non-Rust look-alike; a 50,000-space
  hostile input; a manifest with no rust). The live test is
  `ci parity - live workflows install the container's pinned Rust toolchain (Issue #6017)`.
  `deno task test:unit tests/ci_container_parity_6017_test.ts`: 69 passed, 0
  failed at head.
- Red against base: with `origin/main`'s `cargo-audit.yml` and
  `cargo-upgrade.yml` (`toolchain: stable`) checked out, the file ran 56 passed
  and 1 failed (the live Rust test). It passes at head.
- Corpus run: the rule over all 16 committed workflows finds 2 dtolnay steps
  (`cargo-audit.yml`, `cargo-upgrade.yml`) and 0 findings at head (0 false
  positives). On base the live test fails on those same two workflows'
  `toolchain: stable`. No workflow mentions `rustup` or another Rust installer
  action.
- Related existing tests, unchanged and passing:
  `worker/deno/tests/issue_4683_cargo_install_pins_test.ts`,
  `worker/deno/tests/workflow_hardening_test.ts`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts` (header comment only),
  `worker/deno/tests/audit_template_ready_for_review_5717_test.ts`,
  `worker/deno/tests/workflow_definitions_test.ts`,
  `worker/deno/tests/workflow_template_audit_conformance_test.ts`,
  `worker/deno/tests/container_manifest_test.ts`,
  `worker/deno/tests/toolchain_selfcheck_test.ts`. `actionlint` on both
  workflows reported nothing.
- After merging main at `f91221e0b18728b658a6a1c940269e7ec17ffc09`, the parity,
  cargo-install pins, cargo-audit template, container manifest and
  workflow-definition suites passed: **339 passed, 0 failed**. These checks
  cover the combined branch; they do not establish live fleet deployment.

## Merge verification

- Local affected suites: passed (339 tests).
- Full current-head CI, including both architecture builds: pending. The earlier
  draft gate failed by design and its skipped jobs are not passes.
- Independent PR review: pending.
- #6017 remains open; this PR uses `Part of #6017` and claims no full refresh or
  deployment completion.
