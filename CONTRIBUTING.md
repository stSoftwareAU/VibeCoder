# Contributing to VibeCoder

Thanks for your interest in contributing! VibeCoder is an Apache-2.0
licensed automated GitHub issue worker. This page is a one-stop landing
for human contributors — it points into the existing docs rather than
duplicating them.

For AI agents (Claude Code, Copilot, etc.) working in this repo, the
authoritative coding-standards document is [AGENTS.md](AGENTS.md). The
guidance below summarises what humans need to know to land a change.

## Where to start

- **Project overview** — [README.md](README.md) and
  [docs/OVERVIEW.md](docs/OVERVIEW.md) describe what the worker does
  and how it fits together end-to-end.
- **Internals and architecture** — [docs/INTERNALS.md](docs/INTERNALS.md)
  covers the run loop, claim flow, and the major subsystems.
- **Extending the worker** — [docs/EXTENDING.md](docs/EXTENDING.md) is
  the entry point for adding new commands, templates, or idle-task
  templates.
- **Configuration** — [docs/CONFIGURATION.md](docs/CONFIGURATION.md)
  lists every supported environment variable and config knob.

## Branching

- **`Develop` is the default branch** — open all pull requests against
  `Develop`. `main` is reserved for releases.
- **Milestone branches** — work tagged with a GitHub milestone lands on
  the milestone branch first; the milestone is merged into `Develop` as
  a unit when the milestone closes. See
  [docs/workflows/milestones.md](docs/workflows/milestones.md) for the full
  workflow.
- **Branch names** — descriptive kebab-case, ideally referencing the
  issue number (for example, `issue-2170-add-contributing-md`).

## Commit signing

**Required signed commits are not currently enforced on `Develop`, and
this is a deliberate, auditable decision — not an oversight.**

Every commit on `Develop` is produced by an automation identity
(`service @ ST <maintainer@example.invalid>` and
`Vibe Coder <maintainer@example.invalid>`) committing through
local `git`. Turning on **Require signed commits** in the branch-
protection rule before each of those identities has a registered signing
key would make the requirement **fail closed**: every autonomous merge
would be rejected and the worker fleet would stall. Enabling it safely is
therefore gated on human credential work that cannot be performed from an
unattended worker run:

1. Generate a signing key for each automation account. SSH-signing is
   simplest for a bot:

   ```bash
   git config gpg.format ssh
   git config user.signingkey <path-or-key>
   git config commit.gpgsign true
   ```

2. Register the **public** key as a *signing key* (not an authentication
   key) on the matching bot's GitHub account. This needs access to that
   account's settings, so it is a human-only step — never commit private
   key material (it matches the forbidden-hidden-files allowlist in
   [CODING-STANDARDS.md](CODING-STANDARDS.md#commit-safety--never-commit-hidden-files)).
3. Once **every** automation identity that pushes to `Develop` signs its
   commits, enable **Require signed commits** in the `Develop` branch-
   protection rule / ruleset — the same setup step that already
   configures required status checks (see [docs/MERGE.md](docs/MERGE.md)).

Until those steps are complete, the requirement stays off by design. The
surrounding controls already close most of the workflow-tampering chain:
`.github/CODEOWNERS` names the human repository admins as owners of
`/.github/` (workflows, actions and CI scripts) and `/infra/rulesets/`, so
they are asked to review those paths. On this repository code-owner review
is required (`infra/rulesets/main.json`, Issue #5676), so those owners must
also approve a PR that touches those paths. On the other fleet repositories
it is deliberately **not required**: the fleet reviewer App approves (it
cannot be a code owner), and the reviewer decides whether a PR that removes
or loosens tests still keeps meaningful regression protection: an
unjustified removal is sent back with a request for changes, and only an
unclear product contract (or an explicit per-repo override) is held for the
owner — the trade there is recorded as residual risk R14 in
[docs/THREAT-MODEL.md](docs/THREAT-MODEL.md). The default
branch carries required status checks plus the direct-merge wall
documented in [docs/MERGE.md](docs/MERGE.md). Signed commits would add
provenance verification on top; this note records why that final link is
deferred so the gap is a deliberate choice rather than an implicit one.

## Local quality gate

The repository ships a single quality entry point that mirrors what CI
runs:

```bash
./quality.sh < /dev/null
```

This delegates to `worker/deno/quality.ts` and runs Deno type-check, the
Deno test suite, `deno lint`, `deno fmt --check`, markdownlint, semgrep,
Checkov (registered only where `.github/workflows/checkov.yml` exists), and
gitleaks over the branch's commits (registered only where
`.github/workflows/gitleaks.yml` exists; Issue #5121).
CI additionally runs shellcheck over the repo's shell scripts — the gate
itself does not. Always redirect stdin from `/dev/null` so
unattended runs cannot hang waiting for input.

Run it in the **foreground** and let it finish — each check reports as it
settles, so you can watch progress. Never background it and poll with a
`sleep`/`pgrep` wait loop (Issue #399). While iterating, prefer the fast checks
(`deno fmt` from `worker/deno` (hand-wrap Markdown elsewhere), `deno lint`,
`deno check`, and the test files you touched), then `deno task check:manifests`
— the tree-scanning completeness tests, a few seconds, and the usual reason a
correct change goes red in CI (Issue #1483); the full gate is the last step
before the PR. `deno fmt` governs `worker/deno/**` only; Markdown outside it is
hand-wrapped and checked by markdownlint's structural rules. The formatter
rewraps every paragraph to its own width, so a small edit can become a huge
diff that buries the change (Issue #1503). Match the surrounding wrapping by
hand.

**The gate needs PowerShell 7** (Issue #1598). It runs the `run.ps1` launcher
suites, so a host without `pwsh` fails the gate with a
message naming the remedy rather than skipping them quietly — a skipped test
is not a passed one. The container image ships PowerShell 7.7.1 at
`/usr/local/bin/pwsh` (Issue #1596); on a host, install PowerShell 7 or set
`VIBE_PWSH` to the interpreter's absolute path. The other `setup.ps1` suites
remain integration tests and are still CI's, not the gate's; the gate also runs
the repeat-run suite `tests/setup_repeat_run_6443_test.ts` and the bootstrap
suite `tests/setup_bootstrap_6444_test.ts`, which need `pwsh` too.

**The gate and `deno task test:unit` build the worker's Rust binary**
(`container/vibecoder`) when `cargo` is on PATH, because some Deno tests call it.
See
[Adding a Rust Subcommand](docs/EXTENDING.md#-adding-a-rust-subcommand).

CI-enforced workflows live under `.github/workflows/`, including
`validate-scripts.yml`, `markdown-lint.yml`, `gitleaks.yml`, `semgrep.yml`,
`checkov.yml`, `aws-emulator.yml`, `host-program.yml` and `cargo-git-compat.yml`.
A green local `./quality.sh` is the best predictor of a green PR. It runs on your
system only: `host-program.yml` also builds and tests `container/vibecoder` on
Linux, macOS and Windows.

### Semgrep (SAST) before the push

`semgrep.yml` is a blocking PR check, so a finding it reports costs a
branch, a push and a review cycle before anyone sees it. The gate runs
the same `p/default` ruleset locally, over the branch's changed files
only — the diff against the merge-base with the remote's default branch,
plus anything uncommitted or untracked.

```mermaid
flowchart LR
    E["Edit"] --> Q["./quality.sh<br/>semgrep p/default<br/>(changed files)"]
    Q -->|finding| E
    Q -->|clean| P["Push"] --> CI["semgrep.yml<br/>(same ruleset)"]
    style Q fill:#2d6a4f,stroke:#1b4332,color:#fff
```

- **Install it or it skips, loudly.** `pipx install semgrep` puts the
  binary on PATH; alternatively, a container runtime already holding the
  CI-pinned image (`semgrep/semgrep:<tag>@<digest>` from
  `worker/deno/lib/pinned_actions.ts`) is used instead. The image is
  never pulled by the gate — a mid-run download is exactly the
  critical-path cost this stage must not add. With neither available the
  stage reports `SKIPPED` and names both remedies; `--strict` turns that
  into a failure. Inside the fleet container image, where semgrep is baked
  in, a missing binary is `FAILED` (an image fault, Issue #3726); an
  unreachable rule registry or an over-deadline scan stays `SKIPPED`.
- **A docs-only change costs nothing.** No scannable changed file means
  no scan.
- **`detect-non-literal-regexp` has one standard remedy.** Build the
  regular expression from a literal, or escape the interpolated value
  before it reaches the constructor. A dynamic regex over constants the
  code itself authored is still flagged — change the pattern rather than
  arguing with the rule (Issue #559).

### Checkov (CloudFormation) before the push and in CI

`checkov.yml` scans CloudFormation templates with the digest-pinned
`CHECKOV_IMAGE` (`worker/deno/lib/pinned_actions.ts`) and `CHECKOV_SCAN_ARGS`,
with no SARIF upload, no path filter and no `--skip-path`.
`worker/deno/lib/checkov_report.ts` decides the verdict: a failed check, a parse
error, a skip without an inline `# checkov:skip=<ID>:<reason>`, or a
`.checkov.yaml` / `.checkov.yml` in the scanned root fails. It is a mandatory part of the CI `gate`,
so a red scan blocks merge. `worker/deno/tests/checkov_workflow_test.ts` keeps
the workflow in lock-step with the pin and the scan arguments.

The `checkov` stage of `./quality.sh` runs the same judge over a local scan.
It is registered only where `.github/workflows/checkov.yml` exists. It installs
nothing, pulls nothing and adds no suppression, and the CI `checkov` job stays
authoritative. It tries two routes, in order:

- **A pinned PATH binary.** A `checkov` on PATH is used only when
  `checkov --version` equals `CHECKOV_IMAGE_TAG`. An unpinned binary is never
  run; it is recorded and the gate falls through to the image route. It runs
  with a built environment (no `CKV_*`, `BC_*` or `PRISMA_*` variable, an empty
  private HOME), so neither your environment nor `~/.checkov.yaml` can narrow
  the scan.
- **A pinned image.** `docker` or `podman` is used only if it already holds
  `CHECKOV_IMAGE`, checked with `image inspect`; it is never pulled. The
  checkout is mounted read-only, and `CHECKOV_SCAN_ARGS` (which include
  `--skip-download`) stop Checkov downloading anything. The container receives
  none of your environment.
- **Have a pinned route or it skips, loudly.** With neither route usable the
  stage reports `SKIPPED` and names what is missing; `--strict` turns that into
  a failure. A `.checkov.yaml` or `.checkov.yml` in the scanned directory is
  `FAILED` before any route is tried, so it never reads as `SKIPPED`. A scan over its deadline is `FAILED`. The fleet worker image has no
  pip and no container runtime, so fleet runs show `checkov` as `SKIPPED`; that
  is expected, unlike semgrep.

### Workflow hygiene

The gate also enforces two static invariants over the workflows
themselves:

- **Every multi-line `run:` block opens with `set -euo pipefail`.** GitHub
  runs steps as `bash -e` only, so without the preamble an unset variable
  or a failure mid-pipeline is silently ignored and the step still reports
  green. A block carrying a single command is exempt — nothing can be
  skipped after it.
- **One pinned SHA carries one version comment.** Actions are pinned to
  40-character commit SHAs with the tag recorded in a
  trailing same-line `# vX.Y.Z` comment (Dependabot rewrites only that one,
  so a leading comment goes stale on the first bump). Annotating the same SHA
  `v6.0.0` in one workflow and `v6.0.2` in another destroys the only
  human-readable signal that makes SHA pinning auditable.

## Test layout

- **Deno unit tests** — `worker/deno/tests/`. Run the full suite with
  `cd worker/deno && deno task test`, or target a single file with
  `deno test worker/deno/tests/<file>_test.ts`. The previous top-level
  `tests/` Bats integration suite has been fully migrated to Deno
 ; files carrying a `Migrated from tests/*.bats` header
  in `worker/deno/tests/` cover the original cases.
- **No-grep tests** — every test must call real code and assert on its
  result. Tests that grep source files for patterns or function names
  are rejected; see [CODING-STANDARDS.md](CODING-STANDARDS.md#test-driven-development-tdd)
  for the rationale.
- **Documentation-drift pins identify their own rule** — review each assertion
  in the rule's scoped section. Generic phrases from another rule are not
  protection. Values held by a module or checked-in config file come from
  that live source, never a typed-in copy. See conditions 3 and 4 of
  [CODING-STANDARDS.md](CODING-STANDARDS.md#documentation-drift-tests).
  A pin moved by converting an existing whole-file drift test to `section()`
  is meant to be on base; review its section scope and run the existing drift
  tests. Keep whole-file absence checks whole-file. The optional
  `deno task drift-pins-on-base` helper can investigate a specific drift-test
  defect; do not run a baseline or source-mutation exercise for every pin.
- **Speed budget** — a unit test finishes within 10 seconds. It is a
  target, not a kill: nothing times a unit test at run time, so it is
  enforced by shape (see
  [CODING-STANDARDS.md](CODING-STANDARDS.md#unit-tests)). Slow tests are
  likely benchmarks in disguise — move them to a dedicated benchmark
  file.

## Commit and PR conventions

- Reference the issue number in commit messages (for example,
  `Add CONTRIBUTING.md`).
- Lead with the *what* and the *why*; keep individual commits focused
  and reviewable.
- PR summaries follow the pattern in
  `docs/archive/pr-summaries/` — a short
  `## Summary` (with a `Closes #N` line so GitHub auto-closes the
  issue), an `## Evidence` section (screenshot, benchmark numbers, or
  test results as appropriate), and a `## Test Plan` enumerating the
  tests added or modified.
- **Arm auto-merge the moment a PR is opened** (owner, 2026-10-25). Run
  `gh pr merge <n> --auto --squash` straight after `gh pr create`, whoever
  opens the PR: the worker, an interactive session, Cursor or any other
  agent. A PR merges once it has an approving review and CI is green.
  Nothing else holds it, and a PR left unarmed merges late and collects
  conflicts. When a review requests changes, fix them and dismiss that
  review with a message naming the fix.
- **An incomplete PR is a draft** (owner, 2026-10-23). A draft is work in
  progress: the Quality and dependency checks skip it, the required `gate` fails
  on purpose (so auto-merge can never act on a stale pass), the PR reviewer and
  the auto-merge sweep skip it, and the worker's CI fixer ignores its by-design
  failures (`gate`, or a check whose needs were all skipped); a job that ran and
  failed on a draft still goes to the fixer. Marking it ready (`gh pr ready`)
  runs CI once, and auto-merge is armed at the same time so it merges as soon as
  CI and review pass.
- Use **Australian English** spelling throughout — `colour`,
  `behaviour`, `organisation`, `favour`, `centre`. CI does not block
  on this but reviewers will ask for changes.
- Never stage hidden files (anything matching `.*`) outside the small
  allowlist documented in [CODING-STANDARDS.md](CODING-STANDARDS.md#commit-safety--never-commit-hidden-files) — the
  pre-commit gate blocks accidental secret leaks and `git add -f` is
  forbidden.

## Reporting security issues

Please do **not** open a public GitHub issue for a security
vulnerability. See [SECURITY.md](SECURITY.md) for the hardening checklist and
the private reporting channel, and [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md)
for the design-level threat model.

## Getting help

If something in this guide is unclear or out of date, open an issue
(or a PR fixing it) — we will gladly take both.
