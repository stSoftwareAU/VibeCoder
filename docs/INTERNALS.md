# 🏗️ Worker Internals

This document describes **how the Vibe Coder worker is implemented** — the Deno
module architecture, run loop, issue selection, PR monitoring, and
milestone/dependency handling. It is aimed at implementers and contributors who
need to understand the worker's behaviour under the hood.

For the **user manual** (how to use the worker as a repo owner), see
[docs/workflows/](workflows/README.md). For coding guidelines, see
[AGENTS.md](../AGENTS.md).

## 🔤 Acronyms used in this document

| Acronym | Meaning                                                                                    |
| ------- | ------------------------------------------------------------------------------------------ |
| API     | Application Programming Interface                                                          |
| CI      | Continuous Integration — automated build/test pipelines triggered on code changes          |
| CLI     | Command-Line Interface                                                                     |
| DFS     | Depth-First Search                                                                         |
| PID     | Process Identifier — a unique number assigned to a running process by the operating system |
| PR      | Pull Request — a GitHub mechanism for proposing and reviewing code changes                 |
| TDD     | Test-Driven Development — write failing tests first, then implement code to make them pass |
| TTL     | Time To Live — how long a cached value remains valid before expiry                         |

---

## 📋 Table of Contents

- [0. Deno module architecture](#-0-deno-module-architecture)
- [1. Worker run loop and process lifecycle](#-1-worker-run-loop-and-process-lifecycle)
- [2. Issue selection and claiming](#-2-issue-selection-and-claiming)
- [3. PR monitoring](#-3-pr-monitoring)
- [4. Milestone and dependency handling](#-4-milestone-and-dependency-handling)
- [5. Question answering](#-5-question-answering)
- [6. Recent features](#-6-recent-features)

---

## 🦕 0. Deno module architecture

The Vibe Coder has been fully migrated from shell-based business logic to **Deno
TypeScript**. The architecture follows a **thin launcher + command registry**
pattern:

### Architecture overview

```mermaid
graph TD
    subgraph Launchers["Thin launchers"]
        runsh["run.sh / run.ps1"]
        qualsh["quality.sh"]
    end

    subgraph DenoWorker["worker/deno/"]
        mod["mod.ts — Command registry + CLI entry point"]
        qualts["quality.ts — Quality gate entry point"]
        subgraph Commands["commands/ — 88 command modules"]
            cmd1["run_entrypoint, pid_guard, path_bootstrap"]
            cmd2["claude_runner, claude_auth, prompt_builder"]
            cmd3["git_operations, pr_manager, branch_cleanup"]
            cmd4["find_issues, claim_issue, fetch_issue_data"]
            cmd5["failure_tracker, circuit_breaker, crash_cleanup"]
        end
        subgraph Libs["lib/ — 199 library modules"]
            lib1["config, config_defaults, validation"]
            lib2["github, gh_wrapper, gh_auth"]
            lib3["logger, retry, security"]
            lib4["issue_dependencies, quality_gate"]
        end
    end

    subgraph Tests["worker/deno/tests/ — 305 test files"]
        tests["All tests use deno test + @std/assert"]
    end

    runsh --> mod
    qualsh --> qualts

    style Launchers fill:#2d6a4f,stroke:#1b4332,color:#d8f3dc
    style DenoWorker fill:#74c69d,stroke:#52b788,color:#081c15
    style Tests fill:#6a040f,stroke:#370617,color:#ffd6d6
```

### Command pattern

Every Deno command implements the `Command` interface from `types.ts`:

```typescript
interface Command {
  name: string;
  description: string;
  execute(
    args: Record<string, unknown>,
    config: WorkerConfig,
  ): Promise<CommandResult>;
}
```

Commands are registered in `mod.ts` via `createDefaultRegistry()` and invoked by
name. Registry methods return `Result<T>` types — no exceptions for control
flow.

### Shell↔Deno invocation

The bash bridge (`deno_bridge.sh`) was retired in Issue #97 — nothing sourced it
at runtime. The remaining shell tooling (e.g. `quality.sh`) invokes Deno
commands directly:

```bash
deno run --allow-X worker/deno/mod.ts command-name --arg1 value1 --arg2 value2
```

### Quality gate

The quality gate is implemented in Deno TypeScript (`worker/deno/quality.ts` and
`worker/deno/lib/quality_gate.ts`). The shell wrapper `quality.sh` is a thin
launcher that locates Deno and delegates. The gate runs: benchmark audit,
`deno test`, `deno lint`, `deno check`, `deno fmt --check`, plus mermaid,
markdownlint, semgrep, Checkov, and gitleaks. Shell-script linting is **not**
run by the worker — it is delegated to each target repo's own CI.

Before each gate attempt in an issue run, the quality-gate phase runs the
repository's own formatters over the branch's changed code files and commits the
result (`formatBeforeGate` in `worker/deno/lib/repo_formatters.ts`), so a
formatting-only failure does not spend the agent's one remediation round. It
leaves agent-authored Markdown unformatted. The worker's own Markdown and JSON
under `docs/archive/pr-summaries/` and `docs/archive/handover/` are formatted
afterwards, except a file there that already differs from HEAD, staged or
unstaged: that one is left out of the rewrite and the commit, by the repository
formatters (even a `.json` file a Deno config covers) as well as the archive
step, so its uncommitted edit stays uncommitted (Issue #5328). The completion
phase's call instead stashes it, because its pre-push gate judges the working
tree and its push carries commits only, even in a repository that tracks no Deno
config (Issue #5393); the file then holds its committed copy, which is formatted
and committed like any other archive file where a Deno config exists. The other
callers only leave it out of the rewrite and the commit, and with no Deno config
leave the archive alone. If that check fails, the archive step is skipped with a
warning. Before `deno fmt`, each linkage-only line in archive Markdown is put in
a paragraph of its own (Issue #4802). An archive file over 1 MiB
(`MAX_ARCHIVE_REWRITE_BYTES`) is skipped with a warning and left for the gate to
report. A formatter that fails is only logged: the gate still runs and reports.
The completion phase does the same before its pre-push gate; see "Agent pre-push
hook and the changed-files check" in [CONFIGURATION.md](CONFIGURATION.md).

The **semgrep** stage (`worker/deno/lib/semgrep_check.ts`, Issue #559) closes
the gap that let two PRs sit blocked on the same `detect-non-literal-regexp`
rule: `semgrep.yml` is a blocking PR check, so before this the first sight of a
SAST finding was a red PR. It runs the same `p/default` ruleset over the
branch's changed files only — the diff against the merge-base with the remote's
default branch, plus uncommitted and untracked files — using a `semgrep` binary
on PATH, or a container runtime that **already holds** the CI-pinned
`SEMGREP_IMAGE` (never pulling it mid-gate). No semgrep, no git work tree, an
unreachable rule registry, or a scan past the 300s deadline each report
`SKIPPED` with the reason named; `--strict` promotes that to a failure. A
non-zero exit that is none of those is `FAILED` — an unreadable or empty report
is never read as "clean".

The agent container bakes `semgrep` at exactly `SEMGREP_IMAGE_TAG` (Issue #650),
so a fleet run scans instead of skipping — before that the image shipped no
`semgrep` binary and no container runtime, and the stage `SKIP`ped every time.
See [CONTAINER-IMAGE.md](CONTAINER-IMAGE.md).

The **checkov** stage (`worker/deno/lib/checkov_check.ts`, Issue #3972) is
registered only when `.github/workflows/checkov.yml` exists in the checkout. It
installs and pulls nothing. It uses a `checkov` on PATH only when
`checkov --version` equals `CHECKOV_IMAGE_TAG` (an unpinned binary is recorded
and the stage falls through); otherwise it uses a `docker` or `podman` that
already holds `CHECKOV_IMAGE` (checked with `image inspect`, never `pull`), with
the checkout mounted read-only and `CHECKOV_SCAN_ARGS`, which include
`--skip-download`. A `checkov` on PATH runs with a built environment, not the
caller's: no `CKV_*`, `BC_*` or `PRISMA_*` variable and an empty private HOME,
so neither the environment nor `~/.checkov.yaml` can narrow the scan or upload
results. A `.checkov.yaml` or `.checkov.yml` in the scanned directory is
`FAILED` before any route is tried, as `checkov_report.ts` fails it in CI. The
output is judged by `judgeCheckovRun`, the same judge the CI `checkov` job uses,
and the CI job stays authoritative. With no usable pinned route the stage is
`SKIPPED` with the missing item named; `--strict` promotes that to a failure,
and a scan past its 300s deadline is `FAILED`. The fleet worker image has no pip
and no container runtime, so fleet runs show `checkov` as `SKIPPED`, unlike
semgrep, which the image bakes.

The **gitleaks** stage (`worker/deno/lib/gitleaks_check.ts`, Issue #5121) is
registered only when `.github/workflows/gitleaks.yml` exists in the checkout. It
scans the branch's commit range, `<merge-base with origin/HEAD>..HEAD`: the same
commits CI's `base_sha..head_sha` scan covers, with the merge-base resolution
and history deepening shared with the semgrep stage (`resolveDiffBase` in
`semgrep_check.ts`). A base that cannot be resolved (`origin/HEAD` unset, a
failed history deepen, a failed `merge-base`) is `SKIPPED` on a host, where
`--strict` promotes it to a failure, but `FAILED` inside the fleet container
image: the worker runs the gate non-strict, and a skipped stage would let the PR
through with its commit range never scanned. The failure says the history is
"not available in the worker environment", so the failure classifier reads it as
an infrastructure fault (`missing_tools`), not a finding. Uncommitted changes
are not scanned by this stage, as in CI. It runs the PR job's commit-range
invocation,
`gitleaks git --config .github/gitleaks.toml --redact --no-banner --exit-code 1 --log-opts="--diff-merges=first-parent <base>..HEAD" .`
(the `--config` only when `.github/gitleaks.toml` exists), plus
`--verbose
--no-color`, so each finding prints its file, line and rule with the
secret redacted. It uses the `gitleaks` on PATH. `GITLEAKS_VERSION` pins 8.30.1,
the version the workflow runs; a different version still runs, with the drift
named. With no `gitleaks` on PATH the stage is `SKIPPED` on a host, with the
reason named, and `--strict` promotes that to a failure; inside the fleet
container image, which bakes gitleaks in, it is `FAILED`. The stage passes only
when gitleaks exits 0, reports `no leaks found`, and logs no `ERR` or `FTL`
line, because gitleaks exits 0 with "no leaks found" on an unresolvable revision
range. Leaks are `FAILED` with the redacted findings; a scanner error or a scan
past the 300s deadline is also `FAILED`. CI's `gitleaks.yml` stays the backstop.

Publication paths and where the scan runs: the issue completion gate and the
other `./quality.sh` callers run the stage above through `runQualityGate`. A
fleet babysitter repair does not run that stage: `babysitter-repair` gates a
`BABYSITTER_READY` response with `runBabysitterTreeGate`
(`babysitter_tree_gate.ts`), which runs the pre-push gate over the repair's
uncommitted tree, including the repo CI's cargo clippy and test-target compile
and `deno fmt --check` on the changed files (Issue #5169). That gate also runs
`runGitleaksTreeCheck` (same module, same pinned CLI, config and redaction) once
the other checks pass: the branch's commit range
`<merge-base with origin/<base branch>>..HEAD`, resolved read-only because the
clone's `.git` is mounted read-only, then `gitleaks dir` over each changed file
as it is on disk, since the host commits and pushes those edits next. A file
finding counts only when its line span touches a line the repair added relative
to `HEAD` (any line, for a file not in `HEAD`), because CI scans only the added
lines of each patch; an existing match on an untouched line, such as the PEM
markers in `github_app_auth.ts`, does not block. A finding is `blocked` and
spends a repair attempt, with redacted rule, path and line metadata. A missing
scanner, an unresolvable base, a scanner error or a deadline hit is
`infrastructure` and spends none. The repository's `.github/gitleaks.toml` is
read from the working tree, as CI reads it from the PR head. The worker's
pre-push gate, `gateUnpushedCommits` (`git_push.ts`), which calls
`runPrePushGate` (`pre_push_gate.ts`), has its own gitleaks stage (Issue #5430).
It runs on each push the gate guards (the completion phase's `gateBeforePush()`,
`commitAndPushPending` Step 1b, and the agent's `git push` hook) when the
repository tracks `.github/workflows/gitleaks.yml`, in every mode of the gate,
after the cargo-deny gate and before the pre-flight commands. For each pushed
head it scans `<merge-base of the PR base and the head>..<head>`: every commit
the PR has ahead of its base, including commits an earlier push already put on
the remote, as CI's `base_sha..head_sha` scan does. The PR base is the
completion gate's `origin/<base>`, else the base branch handed to the repair or
hook, else the checkout's default branch. With no base known it scans the
commits on no remote; when none places the range it logs a `[PRE_PUSH_WARNING]`
and scans nothing. It runs `runGitleaksRangeCheck` (`gitleaks_check.ts`), the
same pinned invocation and judgement as the `./quality.sh` stage. A leak blocks
the push as a verdict, with the redacted rule, file and line. A merge-base that
cannot be found for a known base, a scanner error or a scan past 300 s is an
infrastructure failure. Gitleaks absent is an infrastructure failure in the
fleet image, which bakes it in, and a `[PRE_PUSH_WARNING]` (not scanned) on a
host. A pass is listed as `gitleaks (<base12>..<head12>)`. The fleet
babysitter's tree gate turns this stage off (`secretScan: "off"`), because
`runGitleaksTreeCheck` already scans the range and the uncommitted files.

Progress is **streamed**: every check emits one `✓ / ✗ / - name: STATUS (1.2s)`
line to stdout the moment it settles (Issue #399), ahead of the detailed output
and the summary table that are still printed at the end. Progress goes to stdout
rather than stderr on purpose — the worker captures a failing run as
`stdout + stderr` and quotes the **tail** of it into the remediation prompt and
the failure comment, so a progress block on stderr would crowd out the failing
detail those tails exist to carry. Before that, the gate printed nothing for up
to sixteen minutes, so an agent driving it could not tell a slow run from a hung
one and backgrounded it behind a `sleep`/`pgrep` poll loop that consumed the
rest of its execute budget. Callers embedding the gate pass `onProgress` on
`QualityGateConfig`; omitting it keeps the gate silent until it finishes.

### Testing

All tests use Deno's built-in test framework with `@std/assert`. There are no
BATS tests — the migration from BATS to Deno tests is complete. Run tests via:

```bash
cd worker/deno && deno task test
# Or from the repo root:
./quality.sh < /dev/null
```

### Cross-platform support

The worker runs on **macOS**, **Linux**, and **Windows**:

- `run.sh` / `loop.sh` — Bash launchers (macOS, Linux)
- `run.ps1` / `loop.ps1` — PowerShell launchers (Windows)
- `worker/deno/` — Cross-platform TypeScript (all platforms)

Each pair is held to **one contract by a parity test**, so a Windows host never
ends up with a quieter, thinner worker than a macOS one. Each test reads both
scripts' sources, extracts the contract each keeps, and fails on a divergence
that no named exception covers:

| Pair                     | Contract module                        | Parity test                     |
| ------------------------ | -------------------------------------- | ------------------------------- |
| `setup.sh` / `setup.ps1` | `worker/deno/lib/setup_contract.ts`    | `tests/setup_parity_test.ts`    |
| `run.sh` / `run.ps1`     | `worker/deno/lib/launcher_contract.ts` | `tests/launcher_parity_test.ts` |
| `loop.sh` / `loop.ps1`   | `worker/deno/lib/loop_contract.ts`     | `tests/loop_parity_test.ts`     |

The setup contract covers **credential handling** as well as the subcommands
each script runs (Issue #1430): a `provider.env` value carrying a line break
must be refused on both sides (Issue #1301), and credential directories must be
owner-only from the instant they exist rather than created wide and narrowed
afterwards (Issue #1374) — on Windows too, where the guarantee is an ACL carried
by the creation call rather than a umask.

The supervisor gate is the newest (Issue #1403) and the reason the other two
exist: `loop` had no parity test, and the two supervisors drifted to 501 and 148
lines before anyone noticed that `loop.ps1` never pulled its checkout (Issue
\#1401) or resolved its log directory (Issue #1402). It compares the never-exit
loop, the delegated backoff, the resolved log directory, the per-cycle launch
log and its pruning, the checkout refresh, the frozen lockfile, and the launcher
exit statuses each supervisor tells apart — and it reports faults in one
supervisor whatever the other does, because two supervisors that both stop
pulling their checkout agree with each other and are both wrong.

Three asymmetries are intended, and each is **named with the condition that
would end it** rather than tolerated silently:

| Exception                       | Why                                                                                                                   | Lapses when                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `host-side-run-bound`           | `loop.ps1` invokes `run.ps1` in-process and can bound nothing host-side (Issue #423)                                  | a supervisor caps a run without reaping the container the kill orphans (Issue #322) |
| `macos-container-control-plane` | the probe exists for the macOS-only Apple `container` runtime and recovers through the Unix process tree (Issue #323) | a supervisor probes without being able to recover                                   |
| `process-group-signals`         | SIGTERM/SIGHUP reach a bash supervisor through the Unix process group (Issue #1836)                                   | the bash supervisor drops its traps                                                 |

---

## 🔄 1. Worker run loop and process lifecycle

### 🚀 Entry point: `run.sh` / `run.ps1`

[run.sh](../run.sh) (or [run.ps1](../run.ps1) on Windows) is the
cron/launchd/Task Scheduler entry point — a thin launcher that delegates to
Deno. Both launchers follow the same steps:

1. **Locates Deno** — `run.sh` also bootstraps PATH for minimal cron/launchd
   environments (common Homebrew and Deno locations).
2. **Updates the worker checkout** — `deno run … mod.ts worker-checkout-update`
   fetches `origin` and resets the checkout to `origin/<default-branch>`,
   discarding local modifications and untracked files, on the **host** and
   before anything is launched (Issue #512). The branch comes from the
   checkout's own `origin/HEAD`; `--default-branch` names it explicitly. A
   failed update is a loud warning on stderr and in `run_core.log`, never a
   refused launch — a host that cannot reach GitHub still launches the worker on
   the checkout it has; three consecutive failures raise one GitHub issue naming
   the host and the collision (Issue #4204, migrated here with the reset by
   Issue #513). `VIBE_SKIP_CHECKOUT_UPDATE` turns the step off for a development
   checkout or a CI tree, which must not be reset mid-run. A host whose
   `.config.json` says `update_mode: "frozen"` is held at `pinned_ref` instead
   of reset to the tip — the command reads that file itself, because it runs
   before the configuration load — and logs
   `Checkout update skipped: update_mode=frozen, pinned to <ref>` rather than
   skipping silently (Issue #624). A checkout already on the pin is not written
   to; a pin that does not resolve is the same loud warning as any other
   failure, and the launch continues on the pinned checkout it has. Beside it,
   `deno run … mod.ts release-notice` tells a frozen host pinned behind the
   newest release so, in one line naming both versions and the upgrade command,
   on stderr and in `run_core.log` (Issue #690). It notifies only — no pin is
   changed and no checkout moved — and a failed or timed-out check is a warning,
   never a refused launch.
3. **Builds the launch plan** — `deno run … mod.ts container-launch-plan`
   resolves and validates the container runtime, computes the content-derived
   image reference, and constructs the fixed least-privilege mount set. No
   supported runtime is a loud non-zero exit; there is no host mode to fall back
   to (Issue #4).
4. **Builds the image** when that reference is absent locally, and skips the
   build when it is present, then **prunes every other `vibe-coder` tag** — the
   reference this checkout resolves to is the only one a future launch of it can
   use, so the tags it superseded are deleted rather than left to fill the disk.
5. **Reaps a leaked container** — before the build, any `vibe-coder-*` container
   older than the watchdog deadline, or with no live launcher process behind it,
   is killed.
6. **Launches the container**, propagates termination to it so the Deno driver's
   graceful shutdown still runs (`run.sh` forwards `SIGTERM`/`SIGINT`; on
   Windows the console control event reaches the runtime CLI directly and
   `run.ps1` stops the container by name when its own pipeline is stopped), and
   exits with the container's exit status.
7. **Waits under a deadline** — the plan carries a `watchdog` value derived from
   the supervisor's own cap (`VIBE_RUN_MAX_SECONDS`, the worker's maximum run
   duration) plus a margin, so raising the cap raises the watchdog with it. A
   container that outlives the deadline is reaped by `container-reap` and the
   launcher exits `87`, so a wedged container VM cannot block the supervisor
   indefinitely. The cap itself is the last stage of
   [The cycle-deadline model](CONFIGURATION.md#%EF%B8%8F-the-cycle-deadline-model)
   — the only place a still-progressing agent is killed, and the worker stops
   itself before it so work in progress is committed and pushed.

`run.sh upgrade` is the one invocation that runs none of those steps (Issue
\#691): it delegates straight to
`deno run … mod.ts upgrade --base-dir
<checkout>`, which rewrites `pinned_ref`
and all three `pinned_tool_versions` in `.config.json` to what the newest
release records, and exits with that command's status. It is handled before the
`EXIT` trap is installed, so an upgrade is never counted as a launch outcome by
the self-heal backoff, and the shell holds no upgrade logic of its own — the
same delegation shape as `worker-checkout-update`. See
[Configuration — Moving to the latest release](CONFIGURATION.md#moving-to-the-latest-release-runsh-upgrade).

Inside the container, `container/entrypoint.sh` `exec`s
`deno run … worker/deno/mod.ts run-entrypoint`. There is no bash on the runtime
path, and because Deno loads its modules at process start the running driver is
immune to any mid-run change to the checkout — the property the old
`worker/.run_core.sh` shadow-copy provided, now for free. Since Issue #513 the
prelude writes nothing to the checkout at all: the launcher updates it on the
host before the container starts. The two launchers are held to one contract by
`worker/deno/tests/launcher_parity_test.ts`, which fails when their mount sets,
read-only flags, network settings or privilege flags diverge, or when either can
run the worker on the host at all. Containment is mandatory (Issue #4): a
host-execution marker in either launcher is a fault outright, both consult the
[run mode](CONFIGURATION.md) resolver so a configuration naming a removed mode
fails loud in one place, and there is no intended asymmetry left between them.
See [Container Image](CONTAINER.md) for the mount set and the privilege flags.

### 🔄 Worker driver: Deno `run-entrypoint` → `run-core`

The `run-entrypoint` command drives the whole run in a single Deno process via
[run_worker.ts](../worker/deno/lib/run_worker.ts), which replaced the deleted
bash `worker/run_core.sh` conductor. It sequences:

1. **PID guard** — `evaluateRunGuard` detects a still-running previous instance;
   a blocked guard exits 0 cleanly. On proceed it **claims the PID file** with
   this Deno process's PID.
2. **Bootstrap prelude** —
   [run_bootstrap.ts](../worker/deno/lib/run_bootstrap.ts) performs, in-process,
   PATH bootstrap → run-id / `VIBE_RUN_ID` → worker log init (plus gzip of prior
   runs' logs,) → the checkout's default branch, **read** from `origin/HEAD` and
   reported for the orphaned-branch clean-up (`--default-branch` overrides) →
   software-update check. Nothing here writes to the checkout (Issue #513): the
   git reset it used to perform now runs host-side, before the container
   launches, which is what lets `/workspace` be mounted read-only. The
   software-update check is gated only by `--skip-software-update` /
   `SKIP_SOFTWARE_UPDATE`, and an unreadable `origin/HEAD` is logged loud and
   costs the orphaned-branch clean-up, not the run.
3. **Config validation + GitHub-user resolution + gh-scope publication** —
   fail-loud on invalid config or an unresolvable user; the active token's OAuth
   scopes are logged with a `[SECURITY]` tag.
4. **Startup housekeeping** — the one-time disk-space reclaim, log rotation,
   worker-log retention, stale temp-file / work-dir / worktree / Claude-session
   sweeps and orphaned local branch cleanup run as an in-order Deno sequence
   before the first claim. The two GitHub-touching sweeps, stale remote branch
   cleanup and the merged-PR issue sweep, run in the background alongside the
   main loop, so they never delay the first claim (Issue #4822)
   ([run_housekeeping.ts](../worker/deno/lib/run_housekeeping.ts),); each step
   is best-effort — a failure is logged loud but never blocks start. Any
   background sweep still running when the loop ends gets a bounded grace before
   the exit cleanup; one that outlives it is abandoned and resumes on the next
   run.

   Both remote branch sweeps (stale remote branch cleanup and the merged-PR
   branch sweep, [branch_cleanup.ts](../worker/deno/lib/branch_cleanup.ts))
   delete an `issue-*` branch only when its tip is still the head commit of one
   of the merged PRs that used it (`assessBranchStillAtMergedHead` in
   [remote_branch_delete.ts](../worker/deno/lib/remote_branch_delete.ts)). An
   issue that needs several PRs reuses its branch name, so a merged PR on the
   name says nothing about the branch now: another host's run may have pushed to
   it a minute ago. A branch that has moved on, or whose commits cannot be read,
   is kept.

   The merged-PR issue sweep, `merged-pr-issue-sweep`
   ([merged_pr_issue_sweep.ts](../worker/deno/lib/merged_pr_issue_sweep.ts),
   Issue #504), runs last of the background sweeps and touches GitHub. It closes
   every open issue whose fix has already **merged and landed**, whoever
   authored the PR — the set the claim scan refuses for ever as
   `merged-pr-permanent` and which therefore cannot heal itself. It invents no
   new rule: candidates come from the scan's own merged-PR matcher, and the
   Issue #482 ordering guard, the Issue #4396 merge-landing check and the
   trusted-re-label escape hatch all still apply. An issue carrying
   `needs-human` is never closed by it. The match needs positive identification
   (Issue #4478): a merged PR's body closing keywords must name the issue, or
   its title must carry the delimited reference `(Issue #N)`, `(#N)` or `[#N]`.
   A merged PR whose title only mentions a bare `#N` (for example one that filed
   the issue) is recorded as `skipped` (reason: bare title mention, not a fix)
   and the issue stays open.

   Both merged-PR closers and the merged-branch cleanup take their window from
   `gh pr list` listings ordered by update recency (`RECENCY_ORDER_SEARCH`,
   `--search sort:updated-desc`, Issue #2901), not gh's default creation order:
   a merge updates a PR, so a long-lived PR (e.g. a milestone child) merged
   after 30 newer PRs had already merged still lands inside the window instead
   of being pushed out of it.

   Beside that re-label hatch sits the **roll-back marker** (Issue #1770,
   [milestone_rollback_marker.ts](../worker/deno/lib/milestone_rollback_marker.ts)).
   When a milestone roll-back reverts a child's merged PR, the child is reopened
   and re-queued while its PR stays `merged` for ever — so both merged-PR
   closers (this sweep and the priority-1.67 "Close Issues for Merged PRs") used
   to shut it again on the next cycle. A
   `<!-- vibe-milestone-rollback pr="…" revert="…" branch="…" -->` comment
   **authored by the fleet** and dated **strictly after** the merge is now
   honoured the way a trusted re-label is: the issue is skipped with reason
   `rolled-back` and never closed. The same marker from any other account is
   ignored — a comment body is text anyone can post — and so is one dated at or
   before the merge. An unreadable comment thread leaves the issue open, naming
   the cause, rather than closing on an unproven assumption.

   Last, both closers read the merged PR's **own closure block** (Issue #3177,
   [missing_criterion_close_guard.ts](../worker/deno/lib/missing_criterion_close_guard.ts)).
   A PR into a milestone branch merges unreviewed on green CI, so a PR whose
   `## Acceptance Criteria` block marks any criterion `partial` or `missing`
   used to close its issue as completed. The issue stays open with its existing
   labels so the worker can finish it. Both closers also leave the issue open,
   labels kept, when the merged body names it only as `Part of #N` and no
   closing keyword names it (Issue #5135, `namesIssueOnlyAsPartOf`); a closing
   keyword still wins. Both closers record the missing criteria in their
   diagnostic output; they neither apply `needs-human` nor post repeated
   hand-off comments. `ensureIssueClosedIfPrMerged` (the sweep and recovery
   path) logs a did-not-land, missing-criteria or `Part of` hold at WARNING once
   per verdict; an unchanged repeat, including the one the next hourly worker
   start produces, is logged at DEBUG (`decision_warn_signatures.json` in the
   work directory, Issue #4495). When a criterion is marked `partial` or
   `missing`, the PR itself is raised as `Part of #N` rather than `Closes #N`
   (`assemblePrBody`), but a fleet PR's title still names its issue, so the
   closer check is what actually holds it open. `assemblePrBody` also puts the
   keyword word of any closing reference the summary quotes for an issue other
   than the governing one into a code span (`` `close` #M ``, and likewise the
   colon and full-URL forms), so a negated phrase copied from an acceptance
   criterion cannot close that issue on merge (Issue #4783); code the summary
   already holds is left as written. The withhold also rewrites every closing
   reference to the governing issue that GitHub honours in prose (the plain
   `Closes #N`, the colon `Closes: #N` and the full-URL
   `Fixes https://github.com/owner/repo/issues/N` forms) to `Part of #N`
   (`Part of owner/repo#N` for qualified and URL forms). Colon and full-URL
   forms inside code spans and fences are left as written; the plain form is
   rewritten wherever it appears, as before (Issue #4936). The
   `deno task pr-summary-check` "Part of still closes" gate (#4126) names a
   colon or full-URL closing phrase for the run's issue the same way as a plain
   one.

   It spends quota the way the rest of the worker does (Issue #1477): one
   rate-limit pre-flight per sweep, a stop at the first primary-quota refusal —
   reported as one skipped sweep that resumes next cycle, never as one failure
   per repository — the shared `.gh-scan-cache` and `.gh-timeline-cache` on the
   work volume, and its own processed set (`merged_issue_sweep_watermarks.json`,
   Issue #2833) that records only the PRs it closed or ruled out for good, so
   what it left open — or a PR merged out of number order — is reconsidered next
   cycle.

```mermaid
flowchart TD
    A["Open issue"] --> B{"Named by a merged<br/>fleet PR?"}
    B -->|No| Z["Left alone"]
    B -->|Yes| C{"needs-human /<br/>planning?"}
    C -->|Yes| Z
    C -->|No| D{"Issue predates<br/>the merge? (#482)"}
    D -->|No| Z
    D -->|Yes| E{"Trusted re-label<br/>after the merge?"}
    E -->|Yes| Z
    E -->|No| R{"Fleet roll-back marker<br/>after the merge? (#1770)"}
    R -->|Yes| Z
    R -->|No| F{"Merge landed on the<br/>default branch? (#4396)"}
    F -->|No| Z
    F -->|Yes| M{"PR's closure block marks<br/>a criterion partial or missing? (#3177)"}
    M -->|Yes| H["Left open and queued<br/>to finish the missing criteria"]
    M -->|No| G["Closed, naming the PR<br/>and the merge commit"]
    style G fill:#2d6a4f,stroke:#1b4332,color:#fff
    style H fill:#e9c46a,stroke:#b08900,color:#000
```

5. **Main loop** — invokes the `run-core` command
   ([run_core.ts](../worker/deno/commands/run_core.ts)), which builds production
   deps via `createProductionRunCoreDeps()` and runs `runCoreLoop()` with the
   full priority dispatch table. It iterates until `runDurationSeconds` (default
   3,600 = 1 hour) expires, processing at most one item per iteration in strict
   **priority order**. The loop installs its own SIGINT/SIGTERM handlers for a
   graceful shutdown.
6. **Exit cleanup** — a `finally` block runs `runSignalCleanup`
   ([run_housekeeping.ts](../worker/deno/lib/run_housekeeping.ts),), which
   removes the PID file first (so it is reliably gone even if descendant
   termination interrupts the cleanup) and then tears down the orphan-prone
   `claude` / `deno test` subtree via the shared pid-guard logic.

Process-group signalling is **lead-only**
([pid_guard.ts](../worker/deno/lib/pid_guard.ts)): `terminateProcessTree` sends
`kill -<signal> -<pgid>` only when the target _leads_ its group (`pgid === pid`,
which is what `setsid` gives every process the worker spawns). Leadership is the
only group membership provable to belong to a process we started; a group the
target merely belongs to predates our child and holds processes we never
spawned. Our own group, an unreadable group, and a group the target does not
lead all fall back to signalling the pid alone, with descendants handled
separately by `terminateDescendants`. Relatedly, `runClaudeWithTimeout` disarms
its kill the instant `child.status` resolves: once the child is reaped the
kernel may reuse its pid, so a watchdog waking during the bounded stream drain
logs and returns rather than signalling a stranger.

Every PID-based signal is also **identity-gated** (Issue #501). A pid is only a
handle: the kernel re-issues it as soon as the process behind it is reaped, and
a watchdog that fires in that window would signal — or sweep the children of — a
stranger. `runClaudeWithTimeout` fingerprints the agent at spawn
(`captureProcessIdentity`: kernel start ticks on Linux, `ps -o lstart=` on other
platforms) and the terminate helpers re-read that token immediately before every
PID-based signal: the parent before its descendants are swept, and each
descendant before its TERM and again before its KILL. A pid that no longer
matches its fingerprint is reported as skipped and never signalled, so the kill
path cannot reach a process it cannot prove it started.

Linux reads field 22 of `/proc/<pid>/stat` through a bounded `cat` command. That
token survives calendar-clock and timezone adjustments; comparing calendar start
times could refuse to terminate the same live agent after such a shift. An
unreadable or malformed token still refuses PID-based signalling.

The guest memory floor's fallback SIGKILL through the agent's own
`Deno.ChildProcess` handle (Issue #5638) is the exception. It runs even when the
fingerprint capture returned `null`, after the process-tree kill returns and the
agent has not exited. It needs no new process or fingerprint read. Deno
invalidates the handle when it reaps the child and `kill` then throws
`Child process has already terminated`, so this signal cannot reach a reused
PID.

```mermaid
flowchart LR
    S["🚀 spawn agent"] --> F["🔖 fingerprint<br/>pid + start time"]
    F --> W["⏰ watchdog fires"]
    W --> C{"start time<br/>still matches?"}
    C -- yes --> K["☠️ TERM → KILL<br/>pid, group if led"]
    C -- no --> X["🛑 skip: pid reused,<br/>nothing signalled"]
    style X fill:#b7410e,stroke:#7f2d09,color:#fff
    style K fill:#2d6a4f,stroke:#1b4332,color:#fff
```

Per-run logging: each run writes its own `worker-<timestamp>.log`. Those are
bounded by gzip-at-start plus age-based retention, not by size rotation —
[log_rotation.ts](../worker/deno/lib/log_rotation.ts) size-rotates the worker's
other logs (`run_core.log`, `pull.log`, `worker.log`, `cron.log`,
`security.log`, `launch*.log`, `self-heal.jsonl`, `agent-*.jsonl`) and
deliberately leaves `worker-<timestamp>.log` to the two modules below (Issue
\#1267).

Worker-log lifecycle: the running process's `worker-<PID>.log` stays plain text;
every prior run's log is gzipped at the next worker start
([worker_log_gzip.ts](../worker/deno/lib/worker_log_gzip.ts)) and both forms are
deleted by the age-based retention pass
([worker_log_cleanup.ts](../worker/deno/lib/worker_log_cleanup.ts)) once older
than `WORKER_LOG_MAX_AGE_DAYS` (default 3). In container mode the host's
`$HOME/logs` is bind-mounted to `/home/vibe/logs`, so both passes work on one
directory rather than two.

The compression pass's start-of-run summary names that directory and reconciles
against it (Issue #1021) — candidates present on one side, and compressed,
skipped, failed and the current run's own log on the other, with each skip
attributed to its cause:

```text
worker log gzip: /home/vibe/logs: 6 worker log(s) present = compressed 2 +
skipped 3 + failed 0 + current 1; skipped: 3 header-only stub(s) below the
200-byte size floor, 0 owned by a live PID
```

A large stub figure is not a compression problem: it counts consecutive runs
that wrote nothing past their header line, and those are deleted by the
retention pass an hour after they are written.

```mermaid
flowchart LR
    A["worker-PID.log<br/>(current run, plain)"] -->|next worker start| B["worker-PID.log.gz<br/>(prior run, gzipped)"]
    B -->|older than 3 days| C["🗑 deleted"]
    A -->|older than 3 days| C
    B -.->|zcat| D["📖 readable"]
```

### 🔄 Software auto-update (interval-OR-floor, )

[software_updates.ts](../worker/deno/lib/software_updates.ts) checks for Claude
CLI, GH CLI, and Deno updates each iteration. Each tool updates at most once per
interval (default 7 days, tracked via `.last_software_update_check` and per-tool
`.last_successful_update_<tool>` timestamps), with self-healing retry and
exponential backoff on transient failures.

adds a **minimum-version floor**: a tool also updates when its installed version
is below a configured floor (`software_min_versions`, default
`{ claude: "2.1.293" }`), bypassing the timestamp gate. The rule is **run when
interval elapsed OR installed version < floor**:

1. `readVersion(tool)` reads the installed version (`claude --version` →
   `2.1.170 (Claude Code)`) and `parseSemver()` extracts the leading triple.
2. `isVersionBelowFloor()` compares numerically per segment (`compareSemver()` —
   `2.1.170` > `2.1.9`); an unparseable version falls back to interval behaviour
   with a warning.
3. Below floor → the tool is force-updated this iteration even when the interval
   says "not yet"; the global weekly timestamp is only reset when the interval
   actually elapsed, so a floor-only trigger does not skip the next weekly
   `gh`/`deno` check.
4. After a floor-triggered update the version is re-read
   (`verifyFloorAfterUpdate`); still-below-floor is a permanent-failure signal —
   logged once and not retried until the interval elapses. A
   `.last_floor_update_attempt_<tool>` timestamp
   (`recordFloorUpdateAttempt`/`shouldAttemptFloorUpdate`) provides the backoff
   so an unreachable floor never retry-loops every iteration.
5. A skip flag (`SKIP_CLAUDE_UPDATE` and the `gh`/`deno` equivalents) still
   wins, but logs that a version floor is unmet when it suppresses a
   floor-triggered update.

The version reader and clock are injected (the existing `nowFn`/injected-runner
style), so the floor logic is unit-tested with no real spawn or sleep.

#### 📌 Exact-version installs (Issue #623)

`updateClaudeCli`, `updateGhCli` and `updateDeno` also accept a `targetVersion`
on their shared `ToolUpdateOptions`. With no `targetVersion` every path behaves
exactly as above — the release-age gate resolves "latest" and the tool's own
upgrade command runs. With one, the exact version is installed from the artefact
upstream published for it, following the same pattern `container/Containerfile`
uses for its pinned tools:

| Tool       | Pinned install                                                                                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude CLI | `curl` the `@anthropic-ai/claude-code` tarball for that version, then `npm install -g --ignore-scripts <tarball>` (`claude update` takes no version argument)                     |
| `gh`       | `curl` the `cli/cli` release archive `gh_<version>_<os>_<arch>`, extract it, and `install` the binary over the `gh` already on PATH (`brew upgrade gh` takes no version argument) |
| Deno       | `deno upgrade <version>` — the installer already accepts one                                                                                                                      |

Behaviour of the pinned path:

- A tool already reporting exactly that version is **left alone**, with a log
  line saying so, so a launch does not reinstall on every run.
- The release-age gate is **bypassed** when pinned: it is the control for
  unpinned "latest" installs, and a pinned version is an explicit choice.
- A failed install, an unreadable version afterwards, or a version that does not
  match **throws**, naming the requested and the actual version — reusing the
  same `VERSION_COMMANDS` reader as the floor check rather than a second one.

`resolveDynamicVersions()` reports what dynamic mode would install right now for
each of the three tools, resolved through the same release-age gate, so a setup
prompt can offer that as the per-tool default; a version that cannot be resolved
(or has not aged past the quarantine window) is reported ineligible with the
gate's own reason rather than as a usable default.

`resolveQuarantineClearedVersions()` answers the neighbouring question the
release tool-version manifest asks (Issue #726): not "may upstream's newest
release be adopted?" but "which is the newest release the embargo has already
let through?". Upstream ships several times a day, so the newest release is
usually still inside the window; the manifest reads the release history behind
it and records the newest release outside the window. The window itself is
unchanged — a tool with no release past it is still reported ineligible.

```mermaid
flowchart TD
    A["update&lt;Tool&gt;()"] --> B{targetVersion?}
    B -->|no| C["release-age gate → latest"] --> D["tool's own upgrade command"]
    B -->|yes| E{already at that version?}
    E -->|yes| F["log 'already at the pinned version' — no install"]
    E -->|no| G["fetch + install that exact artefact"]
    G --> H{version matches after install?}
    H -->|yes| I["record success"]
    H -->|no| J["throw — requested vs actual named"]
    style J fill:#c92a2a,stroke:#7f1d1d,color:#fff
```

### 📊 Priority order

Each loop iteration checks work queues top-to-bottom and processes the **first
match**:

| Priority | Task                                                                | Deno module                                                                           |
| -------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 1        | PR feedback (thumbs-up or authorised comments)                      | [pr_feedback_processor.ts](../worker/deno/lib/pr_feedback_processor.ts)               |
| 1.5      | Spelling/quality check failures on open PRs                         | [pr_spelling_processor.ts](../worker/deno/lib/pr_spelling_processor.ts)               |
| 1.55     | CI/integration test failures on open PRs                            | [pr_ci_processor.ts](../worker/deno/lib/pr_ci_processor.ts)                           |
| 1.6      | Update open PR branches (merge base in)                             | [pr_branch_update.ts](../worker/deno/lib/pr_branch_update.ts)                         |
| 1.64     | Reconcile PR body digests                                           | [pr_body_reconcile.ts](../worker/deno/lib/pr_body_reconcile.ts)                       |
| 1.65     | Auto-merge catch-up (retry transient failures)                      | [pr_auto_merge.ts](../worker/deno/lib/pr_auto_merge.ts)                               |
| 1.66     | Branch cleanup (delete branches for merged PRs)                     | [branch_cleanup.ts](../worker/deno/lib/branch_cleanup.ts)                             |
| 1.67     | Issue closure (close issues for merged PRs)                         | [issue_lifecycle.ts](../worker/deno/lib/issue_lifecycle.ts)                           |
| 1.7      | Milestone completion (final consolidation PR)                       | [milestone_completion.ts](../worker/deno/lib/milestone_completion.ts)                 |
| 1.71     | Closed-milestone housekeeping (worktrees, branches, stream session) | [milestone_close_housekeeping.ts](../worker/deno/lib/milestone_close_housekeeping.ts) |
| 1.75     | Issue refinement (`refine-issue` label)                             | [refinement_processor.ts](../worker/deno/lib/refinement_processor.ts)                 |
| 1.8      | Question answering (`question` label)                               | [question_processor.ts](../worker/deno/lib/question_processor.ts)                     |
| 1.85     | Planning (`planning` label)                                         | [planning_processor.ts](../worker/deno/lib/planning_processor.ts)                     |
| 1.86     | Custom label prompts (issue phase)                                  | [custom_label_dispatch.ts](../worker/deno/lib/custom_label_dispatch.ts)               |
| 1.87     | Custom label PR prompts (`pr` phase)                                | [custom_label_pr_dispatch.ts](../worker/deno/lib/custom_label_pr_dispatch.ts)         |
| 2        | New implementation issues (globally oldest)                         | [issue_worker.ts](../worker/deno/lib/issue_worker.ts)                                 |

Rows 1.86 and 1.87 are **conditional**: each exists only when the operator has
configured at least one `custom_label_prompts` mapping of that target phase
(`issue` for 1.86, `pr` for 1.87). A fleet that configured neither gets a
byte-identical ladder, and a fleet that configured only `pr` mappings gets 1.87
without 1.86 — an issue-scanning row that could never match is not added. See
[Configuration Reference — Custom Label Prompts](CONFIGURATION.md#%EF%B8%8F-custom-label-prompts).

After Priority 2 — once every issue slot has drained — the cycle runs the
auto-merge sweep **a second time** (`runPostScanAutoMerge` in
[run_core.ts](../worker/deno/lib/run_core.ts)). Priority 1.65 runs before the
work that raises PRs, so it can never see a PR its own cycle created; the
post-scan pass does, and lists live rather than from the cache 1.65 filled. It
is skipped, with a logged reason, on a cycle that did no work — see
[Merge Enforcement — hands-off landing](MERGE.md#hands-off-landing--precedence-and-loud-failure)
(Issue #1136). Every swept PR passes the base check before any arming or branch
update (the GraphQL read is skipped only for an unarmed, non-fix PR on a
milestone base), and a mistargeted or retargeted PR is disarmed, then moved back
onto the base it was opened against, or closed and its issue redone — never held
for a human ([Milestones](workflows/milestones.md), Issues #3433, #4304).

#### 🚦 Primary GraphQL quota exhaustion

GitHub's **primary GraphQL quota** and its **core (REST) quota** are separate
buckets. Once the GraphQL bucket is empty every further GraphQL-backed `gh` call
in the window is guaranteed to fail, while REST calls keep working — the worker
exploits exactly that split (Issue #42).

```mermaid
flowchart TD
    pass["Top of a priority pass"]
    pre{"GraphQL quota probe<br/>(free, headers)<br/>quota gone?"}
    pause["Pause until reset<br/>(Issue #1780 path)"]
    work["Dispatch priorities"]
    call["Any GraphQL-backed gh call"]
    latched{"Primary-quota<br/>latch set?"}
    skip["Skip before the spawn<br/>one line, no retry"]
    fail{"Fails with<br/>'rate limit already exceeded'?"}
    latch["Latch the process until reset<br/>+ write the rate-limit signal"]
    rest["REST fallback on the core quota:<br/>PR create, claim release, label ops"]

    pass --> pre
    pre -- yes --> pause --> pass
    pre -- no --> work --> call --> latched
    latched -- yes --> skip --> rest
    latched -- no --> fail
    fail -- yes --> latch --> rest
```

- **The latch**
  ([primary_quota_latch.ts](../worker/deno/lib/primary_quota_latch.ts)) is a
  process-global set by the shared `gh` chokepoint the first time a call reports
  the primary-quota message. Every later GraphQL-backed call short-circuits
  before the spawn, the telemetry and the retry, so a scan that
  catches-and-continues can no longer drive hundreds of doomed `gh` processes.
  It auto-expires the instant the recorded reset passes.
- **REST stays callable.** `isQuotaExemptGhCall` exempts `gh api <rest-path>`
  (but never `gh api graphql`), so a finished run still releases its claim, and
  [pr_create_rest.ts](../worker/deno/lib/pr_create_rest.ts) still opens the PR
  for an already-pushed, quality-gated branch instead of orphaning it.
- **The reset comes from the GraphQL response headers, not `gh api rate_limit`**
  (Issue #1456).
  [graphql_quota_probe.ts](../worker/deno/lib/graphql_quota_probe.ts) runs
  `gh api --include graphql` for `{ rateLimit { … } }` — a query GitHub does not
  charge — outside the chokepoint, and reads `X-Ratelimit-Remaining` /
  `X-Ratelimit-Reset` from the headers, which GitHub still sends on the
  200-with-errors body it returns once the quota is gone. The REST `rate_limit`
  document was observed reporting the GraphQL bucket as untouched (`used: 0`,
  reset exactly one hour out) while the headers on the same token said a third
  of it was spent and the window reopened in eighteen minutes; fed that view,
  the latch waited a flat hour on every exhaustion and resumed blind.
  `gh api rate_limit` is now only the fallback when the probe cannot run at all.
- **"Already exceeded" has two meanings, and the balance tells them apart.**
  GitHub answers a burst that trips a _secondary_ limit (points per minute,
  concurrent requests, CPU time) with the same "API rate limit already exceeded"
  wording as a spent hourly quota. The chokepoint probes before it latches: with
  the account still holding at least `SECONDARY_LIMIT_MIN_REMAINING` points the
  refusal is a burst, and the latch is a one-minute cool-down (or GitHub's
  `retry-after`, whichever is longer) instead of a hold until the hourly reset.
  Observed in production: the refusal arrived with 4,700 of 5,000 points
  untouched, and the old latch idled the host for the rest of the hour. The
  issue slots draw the same line (Issue #5743): a slot that meets the
  cool-down's signal at its pre-claim guard waits out the reset and claims
  again, rather than draining the pool for the cycle. Only a spent quota, or a
  reset past the cycle deadline, drains.
- **At most four `gh` processes run at once (Issue #5743).** The chokepoint
  queues any call beyond `MAX_CONCURRENT_GH_PROCESSES`, so a sweep that walks
  every monitored repository, running beside the slots and the maintenance lane,
  cannot put twenty calls on the wire in one second and trip the burst limit. A
  queued call's timeout starts when its process does. `gh repo
  clone`, a long
  git transfer rather than an API request, is not counted.
- **The numbers are the account's, not the host's.** GitHub meters the primary
  quota per user, so `used` climbs when a sibling host on the same GitHub
  account spends. That is why the gate asks GitHub rather than trusting its own
  call counts, and why the per-cycle `graphql-quota:` line (see
  [GH-API-OPTIMISATION.md](GH-API-OPTIMISATION.md#telemetry)) says so.
- **The per-pass pre-flight gate** re-runs the probe at the top of every
  priority pass, not just at process start, so exhaustion caused by a sibling
  worker sharing the account is caught before this pass spends anything.

#### 🧭 Scan cursor — resume near where a rate limit fired

A primary GraphQL rate limit that fires mid-cycle pauses the worker until the
quota refreshes, then re-enters the dispatch loop. Without a cursor that resume
restarts at Priority 1 and burns the freshly-refreshed quota on PR feedback,
spelling, CI, auto-merge, etc. before reaching Priority 2 issue scanning.

[scan_cursor.ts](../worker/deno/lib/scan_cursor.ts) persists the priority in
flight to a per-host file `scan_cursor_<hostname>.json` in `WORK_DIR` (schema
`{ priority, repoIndex, savedAt }`, written tempfile-then-rename so a crash
mid-write cannot truncate the live cursor). `runCoreLoop()`:

- **Saves** the cursor as each priority is entered (a cheap integer overwrite).
- **Reads** the cursor when the dispatch loop (re)starts — a fresh process and
  after every rate-limit resume. When the cursor is younger than 60s the first
  sweep skips priorities below `cursor.priority`; the skip applies **once**, so
  the next iteration dispatches from Priority 1 as normal.
- **Resets** the cursor to `{ priority: 1, repoIndex: 0 }` after a successful
  claim.

The filename embeds the hostname (not the PID), so the cursor survives a worker
restart and two workers on different hosts never trample each other. A cursor at
or beyond 60s old is treated as absent — a stale snapshot left by a SIGTERM or
crash never drives a wrong resume.

When the priority dispatch completes a full cycle without processing any work
(`tracker.scanHadSuccess === false`), `runCoreLoop()` invokes the optional
`runIdleTaskFiler` hook before the between-cycle sleep. That sleep is skipped
when the run target has passed or shutdown was requested; cycle callbacks and
circuit-breaker accounting still run. An admitted end-of-cycle sleep is capped
at the remaining time to the target, and SIGTERM or SIGINT wakes it so the
normal run-ending cleanup can proceed. This does not interrupt other cycle
operations or per-issue slot backoffs. The production wiring for
`runIdleTaskFiler` in
[run_core_production_deps.ts](../worker/deno/lib/run_core_production_deps.ts)
delegates to the `maybe-file-idle-task` Deno command
([maybe_file_idle_task.ts](../worker/deno/commands/maybe_file_idle_task.ts)),
which checks every monitored repo for claimable work, shuffles the repo list,
and files a single `idle-task` issue against the first repo with no open
`idle-task` issue. The next iteration claims that issue through the standard
priority dispatch and the idle-task claim handler routes it to the registered
template (today, only `security-scan`). retired the previous in-process
`runIdleSecurityScan` hook and its three state files (`security_scan_idle.json`,
`security-scan-state.json`, `security_scan.lock`). Full details and the
four-phase pipeline are documented in
[Security Scans — Operator Manual](SECURITY-SCAN.md).

### 🔐 PID guard (`worker/deno/commands/pid_guard.ts`)

The PID guard (migrated to Deno TypeScript) provides single-instance locking:

- **Safe command verification** before killing — confirms the PID belongs to a
  VibeCoder process.
- **Cross-platform elapsed time parsing** — handles both BSD (macOS) and Linux
  `ps` output formats.
- **Graceful termination** — sends SIGTERM first, waits a configurable grace
  period (default 30 seconds), then escalates to SIGKILL.
- **Descendant cleanup** — traverses up to 20 levels of child processes to
  prevent orphans, using process groups where available.

After an external agent kill or an incomplete watchdog kill, the runner uses
[`DescendantTracker`](../worker/deno/lib/orphan_collector.ts) to collect
survivors from its saved descendant snapshot. If a cleanup probe or signal
throws, the sweep stops and logs the cause and the PIDs already signalled in an
error and an `ORPHANS_UNCOLLECTED` security event. Surviving descendants are
left running; the agent's output and exit evidence still return to the execute
phase. Successful sweeps retain the `ORPHANS_COLLECTED` event.

Every agent spawn carries a unique `VIBE_AGENT_SPAWN_TAG` in its environment.
Once the agent exits, by any path, the runner terminates the processes of the
same user that still carry that tag: TERM, then KILL after the kill-after bound.
The pass is bounded: tagged processes that keep appearing after the last KILL
round, and pids that fail the identity or tag checks, are not terminated and are
reported as survivors or skipped, with a warning that cleanup is incomplete. A
detached `( … & )` job is re-parented at once and never appears in the
descendant snapshot, so this is the only collection that reaches it. Linux only:
the scan reads `/proc/<pid>/environ` through `grep`
([`agent_leftover_reaper.ts`](../worker/deno/lib/agent_leftover_reaper.ts)).
Each pid is fingerprinted after the scan (`captureProcessIdentity`), then its
tag is read again for that same pid, so a pid reused since the scan holds an
untagged process and is never taken for a leftover. The fingerprint is
re-checked (`isSameProcess`) immediately before every TERM and KILL. A pid with
no fingerprint, no tag or a changed fingerprint is never signalled and is listed
as skipped. The pass rescans while it runs (every second of the TERM wait, then
up to four KILL rounds), so a tagged child a leftover starts meanwhile is
terminated too; if new ones are still appearing at that bound, they are listed
as survivors and the warning says cleanup is incomplete. Events:
`AGENT_LEFTOVERS_COLLECTED`, and `AGENT_LEFTOVERS_UNCHECKED` when the scan or a
rescan fails or a signal, identity or probe throws (Issue #4815).

### 📉 Failure tracking (`worker/deno/commands/failure_tracker.ts`)

The failure tracker (migrated to Deno TypeScript) tracks consecutive failures on
the same work item:

- **Counter** — increments on failure, resets on any success.
- **Threshold** — after `MAX_CONSECUTIVE_FAILURES` (default 3) failures on the
  same item, the process exits. This allows the next cron run to start fresh
  with updated code.
- **Failure keys** — format: `"type|repo|issue_number"`, ensuring failures are
  tracked per work item.
- **Persistent state** — failure counts, circuit breaker state, and cooldown
  timers are persisted to disk (`.failure_state`, `.circuit_breaker_state`,
  `.cooldown_state` files). State survives worker restarts and expires
  automatically (1 hour default), preventing crash-restart loops where a worker
  forgets its failure history.

### ⚡ Circuit breaker (`worker/deno/commands/circuit_breaker.ts`)

The circuit breaker (migrated to Deno TypeScript) prevents the worker from
hammering a failing resource:

- **Open/closed model** — after repeated failures, the circuit "opens" and
  short-circuits further attempts for a cooldown period.
- **Persistent state** — circuit breaker state is saved to
  `.circuit_breaker_state` and restored on restart, so a crash doesn't reset the
  breaker.

### 🔔 Crash notifications (`worker/deno/commands/crash_notification.ts`)

The crash notification module (migrated to Deno TypeScript) alerts operators
when the worker exits unexpectedly:

- **`is_crash_exit()`** — determines whether an exit was unexpected (non-zero,
  not a planned exit).
- **`notify_crash_via_issue_comment()`** — posts a comment on the GitHub issue
  being worked on, so the operator sees the crash in context.
- **`notify_crash_via_webhook()`** — POSTs JSON to `CRASH_WEBHOOK_URL` (5-second
  timeout) for integration with Slack, PagerDuty, etc.
- **Rate limiting** — `should_rate_limit_crash_notification()` enforces a
  600-second cooldown (configurable) to prevent notification spam during rapid
  crash-restart loops.
- **Work stage tracking** — the global `_CURRENT_WORK_STAGE` variable records
  which phase the worker was in when it crashed (e.g., `cloning_repo`,
  `assessing_clarity`, `running_claude`, `running_quality_checks`,
  `posting_pr`). Included in crash notifications so operators can see exactly
  what was happening.
- **Elapsed time formatting** — `format_elapsed_time` converts the duration
  since `_CURRENT_WORK_START_TIME` to a human-readable format (e.g., "12m 34s"
  or "1h 2m 3s") for inclusion in crash notifications.
- **System context collection** — `collect_system_context` gathers system
  diagnostics at crash time: uptime, disk free, and memory pressure.
  Platform-aware (uses `memory_pressure` on macOS, `/proc/meminfo` on Linux).
  All commands wrapped with 3-second timeouts to prevent hangs during crash
  handling.
- **Worker log tail** — `capture_worker_log_tail` reads the last N lines from
  the worker log file for inclusion in crash notifications, with key error lines
  highlighted. Output is auto-truncated to `CRASH_LOG_TAIL_MAX_BYTES` (default
  50,000 bytes).
- **Claude output tail** — `capture_claude_output_tail` reads the last N lines
  from Claude's output file, appended as a collapsible section in crash
  notifications.

### 🧹 Crash cleanup (`worker/deno/commands/crash_cleanup.ts`)

The crash cleanup module (migrated to Deno TypeScript) minimises the blast
radius of unexpected exits:

- Registered as a trap handler, it runs on unexpected exit to clean up
  in-progress issue state — removing heartbeat files and unassigning the worker
  from claimed issues.
- Closes the crash window between claim and heartbeat recording by moving
  `record_heartbeat()` into the setup phase immediately after claiming.

### 🔐 Claude authentication detection (`worker/deno/lib/claude_auth.ts`)

`claude_auth.ts` detects when the Claude CLI needs re-authentication:

- **`isClaudeAuthError()`** — pattern-matches Claude CLI output for
  authentication failures.
- **`claudeAuthActionableMessage()`** — returns clear, actionable instructions
  ("run `claude login`") so operators can fix the problem quickly.

Implemented in Deno TypeScript.

### 🚨 Provider outages and operational health

Provider authentication failures are operational health failures, not GitHub
work items. Report them through the existing worker and babysitter health paths,
with the provider and actionable reason in private logs. The runner records the
structured outage for automatic provider routing; it does not create, edit or
close GitHub issues for provider outages. Routine quota exhaustion remains a
normal park, not a service failure.

A spent balance is a **usage limit**, not a rate limit. It is parked and never
walks the model ladder, and it charges no failure streak or repo back-off. A
conflict run it cuts short is `disrupted`, not failed: see
[MERGE.md → The merge-conflict attempt budget](MERGE.md#the-merge-conflict-attempt-budget).

### 🔄 Unified workflow handler (Deno TypeScript)

The workflow handler provides consistent logging, failure tracking, and GitHub
status updates across all priority workflow handlers (PR feedback, spelling
fixes, CI fixes, refinement, questions, and planning). Implemented in Deno
TypeScript.

### 🩺 Per-iteration health gate

Every priority-loop iteration checks three conditions before it reports the host
healthy (`worker/deno/lib/run_core.ts`). The first two skip the cycle; the third
does not.

| Condition             | Failure behaviour                                             |
| --------------------- | ------------------------------------------------------------- |
| Claude health         | Unhealthy; **skip the cycle**                                 |
| GitHub auth           | Unhealthy; **skip the cycle**                                 |
| Monitored-repo access | Unhealthy; **cycle continues** for the repos still accessible |

The access condition reads the per-repo access store, which only reports a repo
inaccessible after two consecutive access-denied probes, so a transient blip
cannot flip the fleet. An unhealthy iteration sets `lastHealthCheckPassed` to
`false` on the loop result, so the host is recorded as unhealthy rather than
green while its repos 404 (the signature). Recovery is automatic: one successful
probe clears the store and the next iteration reports healthy again — no
operator action, no restart.

#### Naming the inaccessible repos

"This host is unhealthy" is not actionable on its own — the fix depends on
_which_ repos went dark (in the host-3 incident both were `TitlePage/*`, an
identity drift rather than a Claude or `gh` outage). Two surfaces therefore name
them:

- **Worker log** — one structured, greppable line per iteration while the
  condition holds:

  ```text
  [repo-access] host=host-3 status=inaccessible repos=TitlePage/bar,TitlePage/foo consecutive=2
  ```

  `consecutive` is the highest consecutive access-denied count across the named
  repos. The line is emitted at most once per iteration: `logRepoAccessOnce()`
  suppresses a byte-identical repeat from another call site, and the iteration
  boundary (`resetIterationCaches`) re-arms it. A changed repo set is new
  information and logs immediately.

- **Reason string** — `formatInaccessibleReposReason()` in
  `worker/deno/lib/monitored_repo_access.ts` renders the same set as
  `repos inaccessible: TitlePage/bar, TitlePage/foo`. Repos are listed in the
  store's stable lexicographic order, so the string cannot churn between ticks.
  Built-in fleet health reporting was removed in Issue #805, so the worker
  itself publishes this nowhere — it is the helper an out-of-tree health
  reporter reads.

Healthy hosts stay silent — no log line, no reason string. The operator runbook
for this condition — what it means, what the worker keeps doing, and the
identity checks to run first — is
[Host reports unhealthy — `repos inaccessible`](TROUBLESHOOTING.md#%EF%B8%8F-host-reports-unhealthy--repos-inaccessible).
The whole chain is covered end to end by
`worker/deno/tests/worker_health_fleet3_e2e_test.ts`, including the inverse
guard that a rate-limit storm must stay healthy.

```mermaid
flowchart TD
    C{Claude healthy?} -->|no| S1[unhealthy → skip cycle]
    C -->|yes| G{gh auth valid?}
    G -->|no| S2[unhealthy → skip cycle]
    G -->|yes| A{any monitored repo<br/>inaccessible?}
    A -->|yes| U["unhealthy → keep working accessible repos,<br/>no heartbeat, log [repo-access] naming them"]
    A -->|no| H[healthy → heartbeat]
    U --> W[scan + priority dispatch]
    H --> W
```

### 📈 Fleet telemetry — idle, blocked and success rate (Issue #855)

Per-run telemetry said what a run did; it never said how much of the fleet's
wall time was spent doing nothing, or why. `fleet_telemetry.ts` accumulates that
across cycles and the loop emits one machine-readable line per cycle and at
exit:

```text
fleet-summary: wall=92520s idle=39600s idle_pct=42.8 occupied=52920s
  busy=52920s usage_blocked=0s usage_blocked_waits=0 rate_limited=0s
  rate_limit_waits=0 claims=32 successes=17 failures=13 skips=2
  hook_failures=0 success_rate=0.57
  issue_runs=12 issue_split_runs=12 issue_usd=3.9120
  issue_gate_first_attempt_passes=9 issue_duration=18400s
  issue_tier_runs=sonnet=10,haiku=2 issue_tier_usd=sonnet=3.4120,haiku=0.5000
  pr_tier_rejections=sonnet=3,haiku=1 ci_fix_tier_runs=sonnet=4,haiku=1
  ci_fix_tier_usd=sonnet=0.9000,haiku=0.1500 pr_feedback_tier_usd=sonnet=0.6000,haiku=0.2000
  merged_tier_prs=sonnet=8,haiku=2 cost_per_merged_pr=sonnet=0.6170,haiku=0.4250
  idle_by_reason=nothing_claimable_backlog=32000s,host_disk_low=7600s
  failures_by_class=execute=9,timeout=3,setup=1 utilisation=serial=0.57
```

(The real line is one line; it is wrapped here for readability.)

The run's wall time is partitioned into three non-overlapping spans, so
`wall ≈ occupied + blocked + idle`:

```mermaid
flowchart LR
    W["run wall time"] --> O["occupied<br/>≥1 stream holding a claim"]
    W --> K["blocked<br/>rate_limited / usage_blocked"]
    W --> I["idle<br/>scan, maintenance, sleep"]
    I --> R["attributed to the idle census's reason<br/>(nothing_claimable_backlog, dependency_blocked, host_disk_low, …)<br/>or 'served' when the cycle claimed work"]
    style O fill:#2d6a4f,stroke:#1b4332,color:#fff
    style K fill:#9d0208,stroke:#6a040f,color:#fff
    style I fill:#e9c46a,stroke:#b08968,color:#000
```

- **`occupied` is not the sum of per-stream busy time.** With an N-slot pool,
  summing concurrent slots overshoots the wall clock, and subtracting that sum
  would report a half-idle pool as fully busy — zero idle. `occupied` is "at
  least one stream held a claim", so it can never exceed the wall clock. `busy`
  and `utilisation` remain per-stream and do overlap each other; that is the
  point of a per-stream number.
- **Idle reasons** reuse the idle-decision census's own vocabulary. The census
  only sets an explicit skip reason for the claim gates (`host_disk_low`,
  `work_volume_fault`, `cycle_deadline`); a fleet that was genuinely scanned is
  split further by the census's per-repo counts, so `dependency_blocked`,
  `stream_occupied`, `pr_blocked`, `cooldown_local`, `low_priority_suppressed`
  and `work_on_suppressed` are reachable rather than merely declared. Idle while
  unblocked priority work was open (`nothing_claimable_backlog`) is reported
  separately from idle with nothing to claim (`nothing_claimable_empty`) — the
  first is a fault, the second is not.
- **`hook_failures`** counts the post-run callback invocations that did not exit
  0 this run (Issue #2297). It is a fact about the host's hook deployment, not
  about the work the fleet did, so it sits beside the run outcomes rather than
  inside the wall-clock partition and is not accumulated into the durable
  sidecar. `claims=3 successes=2 failures=0` read as a healthy run on GRQ-25
  while every heartbeat the host published was lost; the streak behind the
  number, and where it is published for host-side health reporting to read, is
  in [docs/CALLBACKS.md](CALLBACKS.md#what-the-host-can-read-issue-2297).
- **The `issue_*` counters** are the per-host `issue`-phase figures the
  advisor/executor pilot is compared on (Issue #2347). One completed
  implementation run is recorded from the same completion path that posts the
  run-stats comment, with the same figures that comment renders: `issue_runs`
  counts those runs, `issue_split_runs` how many had the executor split on (so a
  half-configured host is visible rather than averaged away), `issue_usd` their
  summed estimated spend, and `issue_gate_first_attempt_passes` those whose
  quality gate passed on attempt 1 — so the first-attempt pass rate is a
  division of two recorded numbers rather than a grep over every issue's
  comments. `issue_duration` is reported beside the cost and gates nothing. The
  counters accumulate into the same sidecar as the rest; a sidecar written
  before they existed loads with them at zero.
- **`issue_tier_runs` / `issue_tier_usd`** split the same runs and spend by the
  resolved `issue_sub_agent_tier` — `sonnet` or `haiku` (Issue #3403) — so a
  tier migration's cost and volume are visible without reading every run-stats
  comment. They are shown only once a `haiku` run has actually been recorded —
  the example line above is from a host that has recorded haiku runs; a
  sonnet-only host's line is exactly as it was before the split, with no tier
  tokens at all. A sidecar written before the split existed loads its
  accumulated runs and spend as `sonnet`.
- **`pr_tier_rejections`, `ci_fix_tier_*`, `pr_feedback_tier_usd`,
  `merged_tier_prs` and `cost_per_merged_pr`** (Issue #3404) follow the same
  tier split through the PR lifecycle, in the same haiku-gated block and after
  the `issue_tier_*` keys. The tier of a PR is read from the
  `vibe-sub-agent-tier` marker in its body; no marker means `sonnet`.
  `pr_tier_rejections` counts authorised `CHANGES_REQUESTED` reviews per tier of
  the reviewed PR. `ci_fix_tier_runs` / `ci_fix_tier_usd` are `ci_fix` runs and
  their estimated USD per tier of the PR; `pr_feedback_tier_usd` is
  `pr_feedback` runs' estimated USD per tier. Each of those runs also posts its
  figures on the PR as a `## Ci-fix run model stats` or
  `## Pr-feedback run model stats` comment, priced the same way, so a
  send-back's cost is readable on GitHub too. `merged_tier_prs` counts merged
  PRs per tier from the merged-PR listing branch cleanup already fetches.
  `cost_per_merged_pr` is (issue + `pr_feedback` + `ci_fix` USD) ÷ merged PRs
  for that tier, to 4 decimal places, or `n/a` when the tier has no merged PRs.
  The sidecar gains these counters; one written before them loads with them at
  zero (schema stays 1). Reviews and merges are each counted once per telemetry
  window (by review id, or repo and number), and only when submitted or merged
  inside the current window, so a restart does not re-count the persistent
  reviews and recent merges; one that happened while the worker was down is not
  counted. A merged PR with no readable merge time is not counted. A review
  whose PR body cannot be read is retried on the next scan; a CI-fix or
  PR-feedback run whose PR body cannot be read is not counted (logged as a
  warning).
- **A block inside a run** — the agent's own retry ladder sleeps in-process —
  counts towards `usage_blocked_seconds` but not towards `idle_by_reason`: the
  fleet was holding a claim, not idle. This is the one deliberate overlap, and
  it is why the blocked totals can exceed the blocked share of `idle_seconds`. A
  wait cut short because the handler watchdog abandoned the ladder mid-sleep
  (Issue #1667) is not recorded at all — it was never served.
- The metric is `usage_blocked`, not `token_blocked` (renamed): the secret
  redactor masks the value of any `key=value` whose key contains `TOKEN`, so the
  old name published as `token_blocked=***REDACTED***` and the figure was
  unreadable in every log. The persisted sidecar fields keep their
  `tokenBlocked*` names so prior accumulated state still loads.
- **`rate_limited` vs `usage_blocked`** are separated by the shared
  `.rate_limit_signal` file, which now records whether a GitHub API limit or a
  model usage limit wrote it — and, for a usage limit, which provider and which
  credential file ran out (Issue #2002), so a run holding another subscription
  of the same provider is not paused by it and the next start ranks the spent
  one last. A usage signal that names no credential — one left by a worker older
  than that — is retired at start-up when the pool holds two or more
  subscriptions, since it cannot say which one it is about (Issue #2024); every
  honoured usage pause is attributed once in the log. Each carries a wait count
  alongside the total backoff.
- **Failure classes** are the phase a run died at (`setup`, `execute`,
  `quality_gate`, …), with `timeout` taking precedence — so "13 failures" says
  where. A run killed by the launcher watchdog is counted under the class
  `hard_kill`, not a phase, and is reported at the next worker start (see
  [A hard-killed run](CALLBACKS.md#a-hard-killed-run--failureclass-hard_kill)).
  Skips (claim rejected, expected bounce) are excluded from `success_rate`,
  which is `successes / (successes + failures)`.
- **Utilisation** is `busy / wall` per work stream (`serial`, or `slot-N` in the
  issue pool), so "idle should be near zero" is directly checkable.

The totals are persisted to a per-host JSON sidecar
`fleet_telemetry_<hostname>.json` in `WORK_DIR`, holding this run's totals under
`run` and every run this host has recorded under `cumulative`. The hostname
rides in the filename — as it does for the scan cursor — so workers on different
hosts sharing a work volume never clobber one another. It is written after every
cycle and again when the run ends, including the abnormal exits (quota pause,
transient network failure, fatal error): those are precisely the runs whose idle
and blocked seconds an operator needs. A sidecar that exists but cannot be read
or parsed, or that carries a newer schema, is reported in the log before the
cumulative totals restart from zero — it is never dropped silently. This sidecar
only ever describes one host; an operator who wants an `issue`-phase run to
measure or compare behaviour across the whole fleet configures
`fleet_run_archive` (see
[Fleet Run Archive](CONFIGURATION.md#-fleet-run-archive)).

### 📊 PR completion evidence report (Issue #4658)

For the completion-admission pilot (#4942), add `--issue-throughput` to
`pr-completion-report --collect` and supply `--start` and `--end` seven days
apart. The additional `issueThroughput` section counts unique closed issues
whose GitHub closure commit is associated with a PR merged to the repository's
default branch during that window. Abandoned closures are excluded; manual
closures and unproven delivery remain explicitly unknown. PRs merged without
confirmed issue completion and milestone PRs are reported separately.

The same snapshot and verified audit attribution supply issue-to-merge median
and p90, unattended/human/unknown completion, Quality workflow attempts and
cancellations per completed issue, and verified repairs delivering no commits.
Quality means workflow names beginning with `Quality`. Missing workflow names,
truncated CI history or a closing PR outside the collected PR cohort produce
unknown ratios rather than zero. No-change repairs are an observed lower bound;
absence of a delivered-commit list is not evidence of no change. Deployment
heartbeats remain in the existing deployment section, separate from delivery.
The seven-day report informs tuning; it never blocks a PR or issue completion.

`deno task pr-completion-report --input <snapshot.json>` reads a normalised,
read-only evidence snapshot and emits dated JSON.
`deno task
pr-completion-report --collect` builds that snapshot itself and
reports on it. Exactly one of `--input` and `--collect` is required. Neither
mode performs GitHub writes or changes host configuration. `--collect` writes
only the optional `--write-snapshot <path>`, which holds the collected input so
a later `--input` run reproduces the same report. Audit-chain verification
disables interrupted-append recovery, so collection modifies neither journals
nor the audit roster. A `--input` snapshot is not authenticated.

`--collect` reads these sources, all read-only. The audit journals are the
verified fleet source; the review-fleet-prs log is a lower-trust source, set out
under **Review-fleet-prs log** below:

- **GitHub**, through `gh api` GETs only, for each repository in `--repos`
  (default `config.repos`): the default branch; the pull requests created in
  `[start, end)` (`--start` and `--end`, default the fourteen days ending now),
  paged newest first; each cohort PR's reviews, issue events and commits; and
  paginated check runs for every observed PR head, including heads without
  workflow runs; workflow attempts and jobs for heads with workflow runs; and
  commit-head checks regardless of PR state, plus the merge commit of each
  merged PR (read for post-merge regressions only).
- **Audit journals** in each `--audit-dir` (default the resolved audit
  directory). Each directory's chains are verified with `verifyAllChains` and
  each journal is read with `loadEntries`.
- **Review-run records**: `<round>/review-run.json` under each
  `--review-run-dir`.
- **Lifecycle ledgers** named by `--lifecycle-ledger`.
- **Babysitter heartbeats**: `deployment-health.json` under each
  `--babysitter-state-dir`.
- **Review-fleet-prs log**: each `log.jsonl` named by `--review-log`
  (comma-separated, one per host). Lower trust; see below.

Unmatched GitHub reviews, dismissals and merges remain unknown unless
`--human-actor-id <id,...>` explicitly lists their numeric GitHub user ids. This
operator-supplied allowlist is affirmative evidence of human intervention; login
names and bot suffixes do not classify actors. A matching verified fleet journal
action takes precedence, including when automation used an account also listed
as human. Keep automation account ids out of this list. Explicit null actor
identities, unmatched review logs and unmatched fleet history remain unknown;
omitted or malformed actor IDs fail collection. Commit authorship is self-set
metadata, so author-only commits stay unknown even when that author's account is
allowlisted.

The expected deployment comes from `--expected-components` (default
`worker,reviewer,babysitter`), optional `--expected-inventory`
(`hostId/component,...`), `--expected-revision` (default `VIBE_BUILD_COMMIT`;
the command fails when neither is set), the policy fingerprint from
`fingerprintWorkerReviewPolicy(config)`, and `--max-heartbeat-age-hours`
(default 24).

**Host identity.** Worker rows are keyed by the lifecycle ledger's `host`, the
machine hostname from `getHostname()`. That is unchanged, so the subscription
allocation reader still matches it. Babysitter rows (`deployment-health.json`)
and the babysitter's daily `pr-discovery-events.jsonl.YYYY-MM-DD` files use
`reportHostId(escalationHostId())`: `VIBE_HOST_ID` or the short hostname, with
any character outside `[A-Za-z0-9_.-]` replaced by `-`, leading
non-alphanumerics dropped, and at most 128 characters. Reviewer rows
(`review-run.json`) are mapped by the same `reportHostId`, so a free-form
`VIBE_HOST_ID` cannot make the report's host-id pattern reject them. An
`--expected-inventory` entry therefore uses the machine hostname for a worker
and the mapped id for a babysitter or a reviewer.

Discovery appends deduplicate each event, host, repository, PR, head and policy
fingerprint (the SHA-256 the heartbeat also records; legacy rows carry none)
within each UTC day across processes, by reading the bounded daily file under
the append lock. Collection also reads the legacy `pr-discovery-events.jsonl`
and daily files intersecting the verification window, ending at the observation
time or 14 days after verification, whichever is earlier. A combined 16 MiB read
limit marks rollout evidence incomplete with a coverage note when exceeded.
Because deduplication keeps the first row of a day, the rollout check counts a
row stamped before the verification instant when it carries the expected policy
fingerprint; rows with another or no fingerprint count only from the
verification instant.

**Cross-host evidence.** The command reads only the audit directories it is
given. To include another host, export that host's journal directory and pass it
in `--audit-dir a,b`. An action repeated across directories is counted once, and
its verified copy is kept. A host whose journals are not supplied is invisible
to the report. Journals are authenticated only by chain verification: if any
directory's chains fail, or a directory has no journals, every PR's
`actionsComplete` is false. Only `audit-*.jsonl` filenames are covered by the
chain sweep. Other JSONL files contribute unverified actions and a coverage
note, and make the directory incomplete, even beside valid journals.

**Match rule.** A review or dismissal matches one verified fleet action of the
same kind on the same PR within ten minutes either side of the GitHub event. A
review may instead match one review-log record (see below). When the event and
the action both carry a head SHA, the two must be equal. A journalled `review`
without a head SHA can still match a GitHub review that carries a `commit_id`;
reviewer posts at a reviewed head record that SHA. A merge matches on its head
and within ten minutes either side of `mergedAt` (see **Merge window**). Each
commit is attributed to a confirmed, verified implementation, repair or
milestone push whose recorded `deliveredCommits` contains that commit, at or
after its committer date within the PR lifetime. The git chokepoint reads the
remote branch head before pushing and enumerates the old-to-local commit range.
For a new destination it excludes history already in that remote's tracking
refs. This range is recorded even for a failed push, but only a confirmed push
can account for commits. A confirmed fleet branch-update call accounts for only
one commit within ten minutes either side of the call, including GitHub's
asynchronous update commit. Earlier unmatched commits remain unknown. A branch
update does not count as a fix round. Only confirmed reviews and repair pushes
count as review and fix rounds; a rejected push and its successful recovery
retry count as one fix round. Failed fleet attempts remain verified history but
cannot match a GitHub event or provide implementation or merge evidence. One
push can deliver several commits, including commits made long before the
completion gate finishes. An earlier owner commit already on the remote is
excluded from a later fleet push's range. Legacy pushes without delivery
evidence, unsupported push forms and shallow or unavailable history leave
commits unknown rather than falling back to time-based attribution.

**Merge window.** A GitHub merge matches a verified, confirmed fleet `merge`
action only when the action's `headSha` equals the PR's head SHA and its
timestamp lies within ten minutes either side of `mergedAt`. An action stamped
eleven minutes before or after the merge does not match, and nor does one on
another head. A direct merge records its head when it is pinned with
`--match-head-commit`. Auto-merge arming is recorded as `merge-arm` and never
verifies a later merge; neither a disarm nor a re-arm verifies it. A merge entry
written before merge entries carried a `headSha` (the pre-change shape) has no
head to compare, so it never matches. Pre-change merge entries are therefore
read as `unknown` for attribution: the GitHub merge stays `unknown`, and its PR
is not counted as unattended on that account.

**Push linking.** Production writes `git-push` entries with no repository, only
the push target. Such a push links across every supplied repository by branch
name. The name is the target, or the part after the `:` of a refspec, with
`refs/heads/` removed. The push links only when that name belongs to cohort PRs
in a single repository and the push falls inside the PR's lifetime: from its
first commit (or creation if earlier) less ten minutes, to its merge, close or
observation, plus ten minutes. The latest PR created on the branch wins. A push
that carries a repository links within that repository under the same lifetime
rule. Pushes whose target is `HEAD` cannot be linked, because the journal does
not record the branch `HEAD` names. Empty or `-`-prefixed targets cannot be
linked either, and nor can a branch name shared by PRs in two repositories. An
unlinked push leaves its commits as `unknown` actions.

**Review-fleet-prs audit and log.** The review-fleet-prs skill's
`postReviewAtHead` records each actual review-posting attempt through the shared
hash-chained audit writer in `<reviewer-state>/audit`. Successful attempts carry
the reviewer component, PR number, reviewed head and action ID; failed attempts
remain failed evidence. Supply this local or exported directory with
`--audit-dir` alongside the worker and babysitter audit directories. The gate
and post paths also journal each reviewer `update-branch` request as a
`branch-update` action tied to its PR. Its resulting commit is correlated from
the PR commit list within the same ten-minute action window; the request does
not claim the previous head as the refreshed head. An audit-append refusal is
reported on stderr and leaves no verified action. After each successful post,
the skill also appends one line to its `log.jsonl` (`LOG_FILE` in
`.claude/skills/review-fleet-prs/scripts/review_log.ts`, in the skill's state
directory, `stateDir()`). `--review-log <log.jsonl,...>` reads those files, one
per host, with `parseLog`. The review-log contract and parser live in
`worker/deno/lib/fleet_review_log.ts`, shared by the collector and the skill,
which re-exports them. There is no worker-to-skill import. Each record carries
`at`, `repo`, `number` and `headSha`, and an `outcome` of `approved`,
`changes_requested` or `held`. Each is a posted GitHub review: a held PR is
posted as a COMMENTED review.

A record for a cohort PR becomes an unverified `review` action with actor
`unknown` and outcome `confirmed`. It may support matching a GitHub review event
within ten minutes either side, but does not establish trusted automation or
make the PR's history complete. The same record in two logs is one action. The
record's head SHA is retained as supporting correlation evidence; it does not
verify the event. An action links to its PR by repository and number whatever
head it was recorded at. Records for PRs outside the cohort are ignored. A
missing or unreadable file, and a malformed line, are coverage notes; the rest
of the log is still used.

**This log is not hash-chained or tamper-evident.** The audit-chain verification
(`verifyAllChains`) does not cover it, so its records remain supporting evidence
only. They can associate a review event with a timestamp and PR, but cannot
verify the action. A review without a verified audit action therefore remains
unknown for unattended completion. Missing or malformed records are noted in
coverage.

**Dismissals.** The review-fleet-prs skill makes no dismissal call; its
`gate.ts` comments only describe the worker's dismissals. The worker dismisses a
review once its run reaches a conclusive outcome (`retireReview` in
`worker/deno/lib/pr_feedback_processor.ts`), through `markCommentProcessed` in
`worker/deno/lib/pr_comments.ts`, which PUTs
`repos/<repo>/pulls/<n>/reviews/<id>/dismissals`. That call goes through
`defaultGhCommand`, `runGhOrThrow` and `spawnGh`, the `gh` chokepoint the audit
hook sits on, so it is journalled. `actionKindFor` in `audit_hook.ts` labels
that PUT (`…/reviews/<id>/dismissals`) as kind `dismissal`, and records the PR
number. A PUT to `…/reviews/<id>` with `state=DISMISSED` is also kind
`dismissal`. The review-fleet-prs skill makes no dismissal call, so it has none
to journal.

**Unknown and human evidence.** A GitHub review, dismissal or merge with no
matching verified fleet action becomes an `unknown` action unless its numeric
actor id appears in the explicit `--human-actor-id` allowlist. Commit authorship
does not identify the authenticated push actor and cannot verify human repair or
implementation. The unknown action is unverified, outcome unknown, with the ID
`gh:<repo>#<number>:<kind>:<id>`. Matched audit actions take precedence over
review logs regardless of timestamp proximity and retain the kind and identifier
of each GitHub event they account for, even if the event's account is also in
the human allowlist. A review-log match is supporting evidence only; when the
matched GitHub review has an allowlisted numeric actor id, that actor id—not the
log—verifies human attribution.

**Owner gates.** A genuine current owner-only exception is an open PR carrying
`needs-human` whose latest submitted review at its current head is a COMMENTED
owner hold under the current reviewer hold policy. The body must carry the
canonical product-contract question or repository-policy hold and whole-line
policy marker. That exact GitHub review must match a confirmed, verified fleet
reviewer audit action. The hold-body contract is shared with the posting script
in `worker/deno/lib/fleet_review_hold.ts`; an unchained log alone cannot verify
a gate. Truncated review history, a stale head, a legacy blanket test-change
hold, a missing owner question, or a later conclusive review leaves the gate
unverified. Merged and closed PRs cannot be current owner exceptions.

The collector records the verified reason, question or policy, review ID, action
ID, head and timestamp in `ownerGateEvidence`. The report lists these PRs in
`ownerOnlyExceptions` beside its separate `regressions` view and counts them in
`cohort.ownerGatedPrs`. Generic `needs-human` labels stay in the eligible
denominator and count as `unverifiedOwnerGateLabels`. Old snapshots with only
the verified gate boolean remain readable; their exception rows lack detailed
evidence. The rollout check also keeps generic labels in its stranded set and
excludes a verified owner hold only when it already existed at verification.

**Blockers produced.** `needs-human` (from the label, open until it is removed),
`changes-requested` (opened by a CHANGES_REQUESTED review, closed by the next
commit, approval or dismissal), and `ci-failure` (opened when a workflow run
completes with `failure`, `timed_out` or `action_required`). A `ci-failure`
closes at the first later successful run of the same workflow: a later attempt
of the failed run, or a different run on any head of the PR (including a
ready-for-review or reopened run on the same head). It never extends past the
PR's merge or close. When the PR has ended, an open blocker ends at that moment,
and a failure completed after it is not a blocker. Overlapping workflow failure
intervals are combined so waiting time is not counted twice. Concurrency
cancellations do not open a blocker. A `repair-recovery` interval runs from a
failed verified repair action to the next confirmed repair action or verified
fleet dismissal, with repeated failures combined into one wait; `branch-refresh`
runs from a verified branch update to the first completed workflow run or
external check on its correlated commit. A running workflow's last update is not
completion evidence. Both waits are capped by the PR's merge or close; otherwise
they remain open and their duration is measured to observation time. Missing
action or commit evidence remains unknown rather than being inferred from a
login or branch name. When a babysitter repair attempt ends without a push (an
agent failure, an infrastructure, capability or race cooldown, or an agent that
made no change and left the blocker in place), the babysitter journals a
verified `babysitter-attempt` failed repair in its audit journal. The existing
`repair-recovery` interval then covers that cooldown until the next confirmed
repair push or verified fleet dismissal. A successful no-push publication and
review dismissal is not a failed attempt. Owner holds are not journalled,
because they are already `needs-human` waits, and a failure after a push is not
journalled, because that push is already confirmed.

**Regression evidence.** A cohort PR whose title opens `Revert "…"`, or whose
title or body has `Revert #N` or `Reverts #N`, records a regression against `N`
when `N` is a merged cohort PR. It is detected at the earliest such revert and
is resolved when that revert merged. Reverts of PRs outside the cohort are not
observed. Post-merge CI is recorded as `post_merge_ci`: a workflow run on a
merged PR's merge commit (`merge_commit_sha`) that completes at or after the
merge, with a `failure`, `timed_out` or `action_required` outcome. A `cancelled`
run is not a failure, since a concurrency cancellation is not one. It is
resolved by a later successful attempt of the same workflow on that commit.
Post-merge visibility covers the merge commit only: runs on the PR head that
finish after the merge are not post-merge regressions, and later default-branch
commits are not observed. A merged PR whose merge commit SHA is null or absent
has no post-merge CI observed, and a coverage note says so. Each text pattern
reads a bounded slice (a title's first 1,000 characters, a body's first 20,000)
and has no nested or overlapping quantifiers, so each runs in linear time over
its slice. The tests feed long hostile titles and bodies to each pattern and
assert the exact result.

**Rollup derivation.** A milestone PR (base `milestone/…`) gets a `rollupRoot`
by ref only, never from its text. The root is the single cohort PR whose head is
that milestone branch and whose base is the repository's default branch. Zero
such PRs, or more than one, leave the root unset, and a PR is never its own
root. The report counts a merged milestone PR with a root as an intermediate
rollup, not a delivered change, so the root's merge is the one delivery.

**Truncation.** Pull requests are read newest first until the page holding the
cohort's oldest PR, up to 500 per repository. `--max-prs-per-repo <n>` sets that
cap to a positive integer. Rollout verification also reads older pages until
exhaustion or the bound; exhausting that older scan leaves rollout evidence
incomplete. A repository with potentially unseen cohort PRs is listed as
truncated: the command prints a `TRUNCATED` line, returns the repository in its
data, and records it in `coverage.truncatedRepos`. The same field is written
into `--write-snapshot`, so an `--input` replay reports the truncation too.
Paged event lists stop after ten pages, which is a coverage note. Every missing,
unreadable or malformed local file is a coverage note, not a silent drop.

**CI scope.** Collection lists workflow runs by PR branch, matches them to
observed PR and commit heads, and reads check runs for every observed head,
including heads without workflow runs. Workflow attempts and paginated jobs are
read for heads with workflow runs. A shared 5,000-call CI budget bounds each
collection; exhaustion leaves a per-PR coverage note and discards that PR's
partial CI history. Workflow attempts and paginated jobs are read, including for
open and closed-unmerged PRs.

CI collection accepts `--ci-call-budget` (default 5000). A truncated PR is
recorded in the snapshot; delivered CI ratios become unknown and the report
marks CI-failure waiting and post-merge CI coverage incomplete as applicable.

Merge-commit runs are read for post-merge regressions only, and are kept out of
the CI history that feeds the cost totals. Shared evidence is deduplicated by
repository, run and attempt. Truncated history and missing durations remain
visible; cost totals are calculated for delivered changes. Cost totals retain
check-only heads alongside workflow heads; checks on a head already represented
by workflow runs are excluded from those totals to avoid counting workflow jobs
twice.

**Deployments.** A babysitter heartbeat is kept whatever its age, so the report
can call it stale. Review-run and ledger rows older than the heartbeat window
are not counted, and one note says how many were excluded. A ledger row is timed
by its `recordedAt`.

**Rollout check** (`--rollout-verified-at`). A stranded PR was created before
the verification instant, was still open at it (no merge or close at or before
it), and was at least 24 hours old at it. Generic `needs-human` labels remain in
the stranded set; only a verified current owner hold whose review predates the
verification instant is excluded. A PR that merged after the instant is
therefore still stranded. Its discovered, eligible and processed transitions
come from the babysitter's ordinary scan event ledger, not later audit actions.
An unchanged head under an unchanged review policy is recorded again on the
first scan of a later UTC day; same-day scans of it add no row, but a same-day
scan under a changed policy fingerprint does. Ledger write failures are logged
without interrupting the pass; a torn final record is discarded on the next
append. Every expected babysitter host and an explicit deployment inventory must
be present for rollout coverage to be complete; otherwise those counts are
unknown. A host is covered when a discovery event naming it appears in a
supplied `--babysitter-state-dir`; an uncovered host adds the note "PR discovery
events do not cover every expected babysitter host". The check only reads
discovery evidence: it runs no discovery and writes nothing. PRs created before
`cohort.start` are invisible to the cohort denominator. When rollout
verification is requested, the collector separately scans older PRs until
pagination is exhausted or the scan cap is reached, and applies the 24-hour age
threshold when selecting stranded PRs for rollout discovery without adding them
to the measurement denominator. The same per-repository PR scan cap applies;
reaching it while candidates may remain makes discovery evidence incomplete
rather than treating unseen PRs as rediscovered.

**Limits.** `--collect` verifies audit chains with interrupted-append recovery
disabled, so reporting repairs neither journals nor the audit roster. Truncated
history and missing durations remain coverage gaps.

**Accepted limits.** These are known and not mitigated in this change:

- The host babysitter has no `WORK_DIR`; its startup points the existing audit
  hook at a private `audit/` directory under its state directory through
  `VIBE_AUDIT_DIR`. Mutations routed through the shared `gh` and `git`
  chokepoints are journalled. The spawned repair agent has journalling disabled
  so its test or local commands cannot write into the host journal.
- Reviewer review posts now use the canonical audit writer. Earlier posts
  without exported audit evidence remain unknown unless an explicitly
  allowlisted human actor establishes human intervention; the unchained review
  log remains supporting evidence only.
- GitHub actions with no matching verified action or explicit human actor ID
  stay unknown. Commit authorship alone stays unknown even when its author is
  allowlisted. Arming auto-merge cannot verify a later human merge.
- Deployment rows are evaluated per expected host and component. Missing host
  inventory, stale heartbeats, or legacy rows without host and policy evidence
  degrade deployment verification.
- Builds older than this change cannot verify journal entries that carry the new
  fields, nor read ledger rows that carry `reviewPolicyFingerprint`. Upgrade
  every host before exporting journals across them.
- Only current reviewer holds with verified audit evidence establish an owner
  exception. Missing evidence keeps `needs-human` PRs in both the completion
  denominator and the rollout's stranded set.

GitHub responses are read strictly. A key GitHub always sends (for example
`merged_at`, `closed_at`, `labels`, `body`, or a review's `state`) that is
absent fails the collection, naming the PR and field. Only the explicit empty
value (`null`, or `[]` for labels) means none.

The snapshot carries explicit UTC `cohort.start`, `cohort.end` and
`cohort.observedAt` values. PR observations deduplicate by `repo#number`; each
action also has a stable action ID, run and component identity, timestamp,
outcome and PR number. `headSha` is optional and is not used for linking: an
action links to its PR by repository and number whatever head it was recorded
at, so a verified repair at an earlier head still counts toward the PR's
history. Absent source coverage remains unknown. A report labels a merged PR
unattended only when the recorded action history is complete, verified, contains
both implementation or repair and merge actions, and contains no verified human
action. A GitHub user login does not change that result. Older ledger entries
remain readable but do not gain fabricated provenance.

The report keeps stalled and closed-unmerged PRs in the eligible denominator,
counts owner-gated PRs separately only when their gate evidence is verified, and
returns `null` for proportions with no denominator. It separates default branch
deliveries from milestone PRs and intermediate rollup PRs. CI minutes are
unavailable when a delivered change has a run without a duration. Post- merge
regressions and unresolved attribution remain separate from merge speed.
`targetEvaluation` stays pending until a verified rollout has a complete
fourteen-day window; it reports the provisional 90% target and never gates a
merge. The repeatable `rollout` counts distinguish eligible stranded PRs,
rediscovery and processing.

Deployment observations come from the lifecycle ledgers, review-round records
and babysitter heartbeats named above. Each stores a code revision and the same
SHA-256 fingerprint over a fixed allowlist of resolved policy settings:
`issue_executor_split`, `issue_sub_agent_tier`, `issue_reviewer_agents`,
`external_orchestration`, and `resolved_repo_policies`, which holds each
repository's resolved executor split, sub-agent tier and `skipAutoMerge`. No
credentials or raw configuration enter the fingerprint, and changing any
allowlisted setting changes it. The expected value is computed from the current
configuration at collection time, so fingerprints recorded by older builds
report as a policy mismatch until each component writes a new one. Review-run
records written before the `deployment` field existed contribute no row, and one
note counts them. Missing or stale heartbeats, unknown revisions, policy
mismatches and mixed observations make deployment status degraded. The report
never repairs deployment state or changes the ordinary discovery path. The
trusted update route remains the existing
[`worker-checkout-update` launcher step](#-entry-point-runsh--runps1).

```mermaid
flowchart LR
    G[GitHub PR observations] --> S[Evidence snapshot]
    A[Verified audit and round records] --> S
    H[Worker, reviewer, babysitter heartbeats] --> S
    S --> R[Read-only PR completion report]
    R --> T[Fourteen-day rollout evaluation]
```

### 🧾 Lifecycle ledger and issue assignment (Issue #3718)

Part of #3644. Before the first agent invocation of an `issue`-phase run, the
execute phase attaches the run to its issue's stable assignment and appends one
`assignment` event to this host's lifecycle ledger. A run that exits before the
agent is invoked records nothing. A failure to read, mint, post or append is
logged at error level by the execute phase, and the run continues.

**The marker.** The assignment is a hidden comment on the issue:
`<!-- vibe-assignment id="<uuid>" cohort="<label>" -->`. Assignment time comes
from the trusted comment’s creation time. The run reads the issue's comments
through the bounded comment-page helper (`fetchIssueCommentPages` in
`lib/issue_comment_pages.ts`), so a long thread is never read without a cap.
Only a marker posted by a fleet author is trusted: the author is checked with
`isFleetAuthor` against the set `resolveFleetMaintenanceAuthorSet` returns (the
host login, `fleet_pr_authors` and `service_accounts`). A marker anyone else
posted is ignored. The earliest trusted marker wins: a run that minted re-reads
the comments after posting and adopts the earliest trusted marker, so two hosts
that race converge on one assignment — provided GitHub lists a just-posted
comment on the next read. A re-read that fails is logged at error level like any
other failure, and nothing is appended. If the comments cannot be read, the run
mints nothing, since an unreadable thread is never taken as "no marker".

- **Reused.** A trusted marker's id, cohort and assignment time are reused, so a
  restart, or another host picking the issue up, keeps the same assignment.
- **Minted.** Otherwise a UUID is minted with cohort `unassigned` (no experiment
  supplies cohorts yet; #3645 will), and the marker is posted beneath a short
  visible sentence.

**The ledger.** Each run appends its `assignment` event as one JSON line to
`WORK_DIR/lifecycle_ledger_<hostname>.jsonl`. A re-entry of the execute-phase
body, or a later run on the same host, appends the same `eventKey` again, which
the reader collapses to one assignment event per host. The hostname is sanitised
as the fleet-telemetry sidecar's is, so workers on a shared work volume keep
separate ledgers. The `assignment` event records the host, run id, repo, issue
number, recorded time, assignment time, cohort, whether the assignment was
reused, and the treatment: each role's provider, model and effort. The manager
is the `issue` phase's resolved routing; the executor and reviewer are the
`--agents` definitions the run carries, on the Claude provider only. The
Haiku-tier read-only explorer is not one of the three roles and is not recorded.
The treatment also carries the worker version and commit (the build facts the
post-run callback context emits), and the subscription allocation label when one
is configured.

The ledger's union defines five kinds: `assignment`, `invocation`, `follow_on`,
`gate` and `outcome`. This milestone writes the first three; gate and outcome
writers belong to later work. Their keys are:

- `assignment:<assignmentId>:<host>`: the first assignment event per host wins.
- `invocation:<assignmentId>:<runId>:<invocationIndex>`: each runner attempt,
  including failed and timed-out attempts, has its own index.
- `follow_on:<assignmentId>:<repo>:<prNumber>:<kind>:<cycle>:<attempt>`: PR
  maintenance dedupes across run IDs. CI uses the check-run ID and durable retry
  number; feedback uses comment type and ID as its cycle, with attempt 1.
- `gate` is run-scoped; `outcome` uses the PR number when one is present,
  otherwise the run ID.

**Invocation usage (Issue #3719).** The issue run carries its assignment in
async-local storage, so concurrent slots cannot overwrite each other's IDs.
Recording begins after execute-phase assignment resolution. If that fails,
subsequent usage records `assignmentId: unknown`. Each claim gets a separate run
ID so a later claim in the same worker process cannot dedupe away new work. The
single-spawn runner records each subsequent invocation, below the retry ladder,
including pre-PR verification (role `reviewer`). Other calls default to
`manager` unless an explicit role is supplied. In-process sub-agent roles are
not observable: additional model entries carry `sub-agent (unattributed)`,
rather than guessing an executor or reviewer from its model. Setup maintenance
before assignment is not attributed to the issue.

Each invocation records the requested model, observed served model when present,
effort, attempt/index, duration, result and quota status. `limited` means the
provider classified a quota or rate refusal; otherwise quota is `unknown`, not
an assertion that capacity remained. `models` holds each model's token buckets
and API-equivalent estimate, using the existing attribution and pricing table.
`usage: unknown` carries the callback telemetry absence reason. Unknown pricing
or usage omits `estimatedApiEquivalentUsd`; it never means zero spend. These
estimates do not allocate subscription fees or change the daily credit ceiling.

**Refused and capped invocations (Issue #5029).** A split issue run refused
because an executor sub-agent was still unfinished has already run and been
billed. Its error carries the invocation's result, so the event records that
result's provider, served model and token buckets, with result `failure`. A
plain error with no result still records provider `unknown` and usage `unknown`,
never zero. A turn-cap stop is raised in the retry ladder, after the
single-spawn runner has recorded the invocation, so it has exactly one event.
The execute phase likewise adds both kinds of billed invocation to the run's
cost/model figures and its CodeGraph and Graft tallies, one entry per
invocation, including the bounded in-process retry.

**PR follow-ons (Issue #3720).** PR creation adds the worker-owned
`<!-- vibe-assignment-id id="<uuid>" -->` marker, and body refresh preserves it.
Quoted markers in summaries and extra sections are neutralised before the real
marker is appended. CI-fix and feedback runs that invoked an agent append a
`follow_on` event, priced from their captured attempts. A marker-less or
ambiguous PR records `assignmentId: unknown`; an unreadable PR body is an error,
not a missing marker. The existing fleet counters retain their previous inputs.

**Dedupe on read.** The writer is a plain append. The reader keeps the first
line for each `eventKey`, so a replay after a restart is harmless.

**Fail loud.** A missing ledger reads as empty. An unreadable file, or any line
that is not JSON, fails validation, or carries a newer schema, raises
`LifecycleLedgerReadError` naming the path and line; its message never echoes
the raw line. A failed append raises `LifecycleLedgerAppendError`. Nothing is
skipped silently.

**The allowlist.** Every event is validated before it is written and again when
it is read. A key the event kind does not name is refused, so a prompt, an issue
body or any other field outside the schema has no key to be written under. A
value of the wrong shape is refused too. Identifiers (host, run id, provider,
model, effort, agent, gate, version and commit) must match a bounded token
pattern with no `@` or whitespace, which refuses an e-mail address and
multi-word prose. Labels (cohort and subscription allocation) are lowercase
`[a-z0-9._-]`, at most 64 characters, which also refuses an e-mail address. The
patterns do not recognise a single-token secret, such as a `ghp_…` GitHub token
or an `sk-…` API key, or a bare GitHub login: such a value placed in an
identifier field would be validated and written. What keeps them out of the
`assignment` event is where its identifiers come from — the host name, the run
id, the provider's model routing, the run's `--agents` definitions and the
worker's build facts. A refusal names the field and the rule, never the value.

```mermaid
sequenceDiagram
    participant Exec as Execute phase
    participant Issue as Issue comments
    participant Ledger as Lifecycle ledger
    participant Agent as Agent
    Exec->>Issue: read comments through the bounded page helper
    alt trusted marker found
        Issue-->>Exec: reuse id, cohort and assigned time
    else no trusted marker
        Exec->>Exec: mint UUID with cohort unassigned
        Exec->>Issue: post marker comment
        Exec->>Issue: re-read comments and adopt the earliest trusted marker
    end
    Exec->>Ledger: append assignment event
    Exec->>Agent: invoke agent
```

### 🎚️ Per-slot idle accounting — utilisation against capacity (Issue #925)

`fleet-summary:` answers "was the **fleet** occupied?" — occupancy there is
deliberately "at least one stream held a claim", so a two-slot pool with one
slot working reads as fully occupied. That is right for the wall-clock partition
above, and wrong for the question an operator asks of a pool: **is any slot
doing nothing?**

A two-slot fleet ran 47 minutes with `s1` working an issue and `s2` re-scanning
every 30 seconds and finding nothing. It recorded zero idle seconds, emitted no
`idle-detect` / `idle-census` / `idle-hooks` line and filed no idle-task,
because every idle instrument was gated on the per-cycle, fleet-wide
`tracker.foundClaimableIssue` flag that `s1`'s claim held true for the life of
the cycle. Half the fleet was invisible.

`slot_idle_accounting.ts` measures the same run against the capacity the
operator configured, and the loop emits its line beside `fleet-summary:`:

```text
slot-utilisation: slots=2 wall=2820s available=5640s occupied=2820s
  occupied_pct=50.0 idle=2820s idle_pct=50.0 blocked=0s unstaffed=0s
  occupied_by_slot=s1=2820s idle_by_slot=s2=2820s
  blocked_by_reason=none blocked_stops=none
```

(One line in the log; wrapped here for readability.)

The denominator is capacity, not wall time —
`available = configured slots ×
run wall seconds` — against which four
non-overlapping spans are booked:

- **`occupied`** — slot-seconds a slot held a claim. Everything a claim does is
  occupied: setup, the agent run, running tests, the quality gate, review. A
  claim that sleeps on the agent's own rate-limit retry ladder is occupied too,
  matching `fleet_telemetry`'s in-run rule — the slot is holding work, not
  looking for it.
- **`blocked`** — slot-seconds the whole fleet was paused waiting for a quota,
  split by the same two reasons `fleet-summary:` uses: `rate_limited` (GitHub
  API) and `usage_blocked` (model usage), read from the shared
  `.rate_limit_signal` file. Booked from the loop-level pauses, where the
  waiting actually happens; a slot that meets an active signal at its pre-claim
  guard drains the pool at once rather than waiting in the slot, and that stop
  is counted per reason in `blocked_stops`. The exception is a GitHub secondary
  (burst) cool-down (Issue #5743): when the account still holds the hour's quota
  and the reset falls before the cycle deadline, the slot waits out the reset
  itself, books those seconds as `rate_limited`, and claims again. Draining for
  a one-minute cool-down stopped every claim for the rest of the hour.
- **`idle`** — slot-seconds a live slot spent looking for work and not finding
  any, **per slot**. This is the number that must stay near zero, and the number
  that read as zero for 47 minutes.
- **`unstaffed`** — the remainder: capacity that existed while no slot was
  running at all (start-up, the serial priority ladder, the end-of-cycle sleep).
  Reported rather than folded into idle, because a slot that does not exist
  cannot be said to be looking for work.

A fifth span sits outside that partition, because it describes a host that ran
**no** slot at all — a host whose containers cannot reach the network parks
itself (Issue #997), and reporting that as an absence is what let one host sit
parked and unnoticed. Its launcher emits the same line with the capacity the
fleet has lost and the reason it lost it:

```text
slot-utilisation: host=GRQ-23 slots=2 wall=1800s available=3600s occupied=0s
  occupied_pct=0.0 idle=0s idle_pct=0.0 blocked=0s unstaffed=0s
  occupied_by_slot=none idle_by_slot=none blocked_by_reason=none
  blocked_stops=none unavailable=3600s unavailable_pct=100.0
  unavailable_reason=container_egress_blocked
```

- **`unavailable`** — slot-seconds no slot could be run for, with `host=` and
  `unavailable_reason=` naming the machine and why. The three fields appear
  **only** on a parked host's line, so a running pool's line is exactly the one
  above.

The same change moved the idle **hooks** — the idle-detect audit, the
idle-decision census and the idle-task filer — to fire when _a slot_ has no
claimable work, not only when the whole fleet found nothing. The gate was
**not** widened back to `scanHadSuccess` (Issue #2048): an adjacent repo's PR
feedback still must not drive the decision. Only the scope of the question
changed, from the fleet to the slot. See
[the idle-task framework's coordination guards](IDLE-TASK-FRAMEWORK.md#coordination)
for the single-flight latch that stops N idle slots filing N issues.

### 🚪 Exit conditions

The worker exits when any of these occur:

| Condition                               | Behaviour                                                         |
| --------------------------------------- | ----------------------------------------------------------------- |
| Run duration expired (1 hour)           | Normal exit; cron restarts with fresh code                        |
| Claude CLI unresponsive or rate-limited | Health check failure; exit for retry                              |
| Claude CLI authentication expired       | Detected by `claude_auth.ts` (Deno); exit with actionable message |
| 3 consecutive failures on same item     | Self-healing exit via failure tracker                             |
| Configuration validation failure        | Immediate exit                                                    |
| Deno missing (required dependency)      | Immediate exit                                                    |
| Git reset failure                       | Cannot sync with repo; exit                                       |

### 🩹 Self-healing mechanisms

The worker is built to recover from just about anything — crashes, stale state,
network hiccups, and even its own mistakes:

- **Repo reset** — on startup, resets to the checkout's default branch (from
  `origin/HEAD`) to recover from crashed partial edits.
- **Shadow-copy execution** — protects against mid-run `git pull` corruption.
- **Pre-Claude validation** — `validate_repo_format` catches broken repository
  states (uncommitted changes, detached HEAD, divergence) before invoking
  Claude, avoiding wasted Claude credits on a doomed run.
- **Disk space cleanup** — the `disk-space` Deno command reclaims space when the
  disk nears capacity.
- **Stuck issue detection** — the `stuck-issue-detector` Deno command detects
  issues that have been assigned but not progressed, using heartbeat tracking.
  Enhanced with `detect_assigned_without_heartbeat` to recover issues assigned
  to the worker but with no heartbeat file at all (e.g., after a crash between
  claim and first heartbeat). Uses a 30-minute grace period before unassigning.
- **Heartbeat during Claude execution** — background heartbeat updates run while
  Claude is working, so stuck-issue detection can react within minutes rather
  than waiting for the full timeout.
- **Heartbeat marker adoption** — the marker comment is owned by the **work
  item**, not the run. `publishOrRefreshMarker()`
  (`worker/deno/lib/heartbeat_storage.ts`) used to decide POST-vs-PATCH purely
  from the local `.heartbeat-marker_<repo>_<n>` state file, so every run that
  started without that file (new host, cleared claim, wiped `/tmp`) posted a
  fresh comment — private-repo-14 collected nine markers in ~70 minutes. When
  the state file is missing, `findExistingMarkerComment()` now looks for the
  newest **fleet-authored** `VIBE_CODER_HEARTBEAT` comment and PATCHes it
  instead. A **cleared** marker (`epoch 0` + `cleared:`) is a valid adoption
  target — it is revived for the next claim rather than left as litter — while a
  marker still live on **another** machine is never adopted (that is contention:
  logged, then POST, unchanged race detection). Non-fleet authors are filtered
  with the same union `scanHeartbeatMarkers()` uses, so a forged marker can
  never be adopted (semantics). `clearHeartbeat` keeps the state file with
  `released: true` so a re-claim on the same host revives its comment without an
  API call; the GitHub-side finder is the cold-host fallback. Every adoption
  failure is non-fatal and degrades to the old POST path.

  ```mermaid
  flowchart TD
      S["publishOrRefreshMarker()"] --> F{"local marker<br/>state file?"}
      F -- "yes, released" --> R["PATCH — revive comment"]
      F -- "yes, live" --> W{"inside refresh<br/>window?"}
      W -- yes --> N["no-op"]
      W -- no --> R
      F -- no --> L["findExistingMarkerComment()<br/>fleet-authored only"]
      L -- "none / lookup failed" --> P["POST new comment"]
      L -- "live, other machine" --> P
      L -- "own or cleared marker" --> A["PATCH — adopt comment"]
      A -- "PATCH failed" --> P
      style A fill:#2d6a4f,stroke:#1b4332,color:#fff
      style P fill:#adb5bd,stroke:#6c757d,color:#000
  ```

- **Heartbeat comment sweep** — adoption fixes future behaviour; it does not
  remove the litter already on GitHub. Two kinds accumulate: **orphaned live
  markers** (POSTed by a run that died before `clearHeartbeat()` reached them,
  so their epoch keeps reading as a live claim until it ages out) and **blanked,
  abandoned markers** (every released claim leaves one more near-empty comment).
  `sweepHeartbeatComments()` (`worker/deno/lib/heartbeat_sweep.ts`) collapses a
  thread down to at most one marker comment. Only **fleet-authored,
  marker-only** comments are candidates — `isHeartbeatOnlyBody` strips the
  markers, the visible status line, and the **Progress** log, and anything left
  over is prose, so a claim comment (`CLAIM_LOCK` + "Claimed by …") or a human
  comment is never touched. The survivor is the adopted comment
  (`keepCommentId`) or the newest comment carrying a live marker; when every
  marker has been released the thread legitimately ends with **zero**.

  Deletion is gated on _not changing any recovery decision_: a **cleared**
  marker is only deleted once the thread has been quiet longer than
  `CLEARED_MARKER_GRACE_SECONDS` (past that point `shouldHonourClearedMarker()`
  already stops honouring it, so recovery reads it exactly as it reads an absent
  comment), a marker from **another live machine** is only deleted once its
  epoch has aged past `stuckIssueTimeout` — and that case is counted as
  `orphanedLiveMarkers`, because a spike means runs are dying before they
  release. This machine's own duplicate markers are always sweepable. A DELETE
  is confirmed from the HTTP status line (`gh api -X DELETE … -i`) so a silent
  `gh` failure can never be counted as a success, and one failure never aborts
  the rest of the sweep.

  The sweep runs automatically from the adoption path, so a thread self-heals as
  it is worked, and on demand via the `sweep-heartbeat-comments` Deno command:

  ```bash
  deno run mod.ts sweep-heartbeat-comments --dry-run
  deno run mod.ts sweep-heartbeat-comments --repos org/repo --issue 3644
  ```

  ```mermaid
  flowchart TD
      L["list comments"] --> F{"fleet author<br/>AND marker-only?"}
      F -- no --> K["never touched"]
      F -- yes --> C{"marker state"}
      C -- "cleared, aged past grace" --> D["DELETE"]
      C -- "cleared, still fresh" --> R["retain"]
      C -- "own machine" --> D
      C -- "other machine, aged out" --> O["DELETE + count orphan"]
      C -- "other machine, live" --> R
      C -- "the keep target" --> S["survivor"]
      style D fill:#9d0208,stroke:#6a040f,color:#fff
      style O fill:#9d0208,stroke:#6a040f,color:#fff
      style S fill:#2d6a4f,stroke:#1b4332,color:#fff
      style K fill:#adb5bd,stroke:#6c757d,color:#000
  ```

- **Milestone progress log** — a beating marker still says nothing about _what_
  the worker is doing. `recordMilestone()`
  (`worker/deno/lib/heartbeat_storage.ts`) appends a short, worker-authored line
  to a rolling log persisted in the `.heartbeat-marker_<repo>_<n>` state file
  and rendered as a **Progress** block inside the _same_ heartbeat comment — a
  milestone never posts a new comment. It publishes through
  `publishOrRefreshMarker()` with `minRefreshSeconds: 0`, so progress appears
  immediately instead of up to five minutes later; ordinary periodic beats keep
  honouring the refresh window. The log is capped at `MAX_MILESTONES` (10,
  oldest evicted) and each entry is flattened to one line and truncated to
  `MILESTONE_TEXT_MAX_LENGTH` (120 chars), so the machine-readable
  `<!-- VIBE_CODER_HEARTBEAT:… -->` line — and therefore
  `parseHeartbeatMarker()`, `scanHeartbeatMarkers()` and the recovery classifier
  — is never disturbed. The log survives beats, a state-file reload, comment
  adoption, and release (`clearHeartbeat()` keeps it beside the `cleared:`
  signal). Every failure is swallowed: `recordMilestone()` always returns
  `{ ok: true }` so progress reporting can never abort the work it describes.
  Processors reach it through `deps.crashHandling.recordMilestone`; the PR CI
  fix path (`pr_ci_processor.ts`) emits claim → diagnosis (fix attempt N of M) →
  fix pushed (short SHA) → released.

  ```mermaid
  sequenceDiagram
      participant P as pr_ci_processor
      participant H as heartbeat_storage
      participant G as GitHub comment
      P->>H: recordMilestone("Claimed …")
      H->>G: PATCH (immediate, gate bypassed)
      P->>H: recordMilestone("Diagnosing `test` — attempt 1 of 3")
      H->>G: PATCH
      Note over H,G: periodic beat inside window → no call
      P->>H: recordMilestone("Fix pushed (`a1b2c3d`) …")
      H->>G: PATCH
      P->>H: clearHeartbeat()
      H->>G: PATCH epoch 0 + cleared + Progress log
  ```

- **Unified claim release** — every scan-loop path that releases a claim
  (success, failure, skip-after-claim, **and a `processIssue` that throws**)
  calls the single `releaseClaim()` helper
  (`worker/deno/lib/heartbeat_storage.ts`), which unassigns the worker **and**
  clears the heartbeat/marker. Both steps are best-effort and independent — a
  failure in one never blocks the other, and a double-unassign is a harmless
  no-op. This fixes incident, where the failure path cleared the marker but left
  the issue permanently assigned, blocking all future pickup.
- **A throw is a terminal run, so it releases too** (Issue #1222) — a
  `processIssue` that throws stops its heartbeat in a `finally` (the pipeline's
  `stopHeartbeat`, `runWithRouteClaim`'s for a pre-pipeline route) but used to
  re-throw without unassigning, leaving the issue **assigned with a dead
  marker** until the ~30-minute assigned-without-heartbeat recovery freed it —
  half an hour parked after a crash that should have freed it in seconds. Both
  work streams now release before the throw unwinds: the slot pool's own catch
  (Issue #4178) and the serial loop's (Issue #1222), each carrying the derived
  failure outcome so the release comment states what happened. `claimNotHeld`
  does not apply on this path — every stand-down _returns_ rather than throwing,
  so a throw never carries one.
- **A run that never held the claim releases nothing** (Issues #1139, #1193) —
  the fleet runs every host under one GitHub login, so
  `gh issue edit --remove-assignee <githubUser>` removes **whichever** host's
  assignment is on the issue. A run refused the claim therefore used to strip
  the _winner's_ assignee and clear the winner's live marker, leaving a running
  agent unassigned and the issue claimable by a third host. Every path that can
  stand down now reports `claimNotHeld` — the pre-pipeline routes through
  `routeRunResult` ([`route_claim.ts`](../worker/deno/lib/route_claim.ts)) and
  the standard pipeline through `WorkOnIssueResult.claimNotHeld`, set by the
  setup phase's claim refusal — and `releaseIssueClaim` then releases nothing.
  The post-run callbacks still fire, so the stand-down is reported.
- **Claim-lock integrity** — the assignee _is_ the claim lock every host checks,
  so an issue must never be "unassigned with a live heartbeat". VibeCoder#185
  was unassigned at 06:31Z with no release comment while its heartbeat kept
  beating to 06:40Z; for nine minutes any host could have started a second agent
  on the same issue and branch. Three invariants hold it shut:

  1. **Claim availability** — `claimIssue`
     ([`claim_issue.ts`](../worker/deno/lib/claim_issue.ts)) treats an
     unassigned issue whose fleet-authored heartbeat beat within
     `LIVE_HEARTBEAT_WINDOW_SECONDS` (2× the marker refresh interval) as
     unavailable, refusing the claim with reason `heartbeat_active` and logging
     `heartbeat_active_without_assignee` at WARNING so the broken state is
     visible. A released marker (epoch 0 + `cleared:`) and a forged marker from
     outside the fleet never block a claim.
  2. **Live-slot holds** — the recovery and cleanup passes (`recoverStuckIssue`,
     `detectAssignedWithoutHeartbeat`, `recoverStaleGithubAssignments`, and the
     Priority 1.68 closed-PR pass in
     [`stuck_recovery.ts`](../worker/deno/lib/stuck_recovery.ts)) consult the
     pool's `InFlightRepoRegistry` through
     [`live_slot_holds.ts`](../worker/deno/lib/live_slot_holds.ts) and leave an
     issue a live slot owns completely alone — only the owning slot's release
     may remove an in-flight claim's assignee. The skip is logged and recorded
     as the `skipped:live_slot` recovery decision.
  3. **Release order** — `releaseClaim()` stops the heartbeat and posts the
     outcome **before** dropping the assignee, and `recordHeartbeat()` refuses a
     beat for an already-released claim (loudly: WARNING plus an `{ ok: false }`
     result). The next claim on the issue lifts that guard via `startHeartbeat`
     / marker seeding.

  ```mermaid
  sequenceDiagram
      participant S as Owning slot
      participant H as heartbeat_storage
      participant G as GitHub issue
      participant P as Sibling host
      S->>H: releaseClaim()
      H->>G: PATCH marker — epoch 0, cleared, outcome
      Note over H: guard armed — no beat may follow
      H->>G: remove assignee (claim lock dropped last)
      P->>G: pre-claim check — assignees + heartbeat markers
      G-->>P: unassigned, marker cleared → claim allowed
  ```

- **Release the claim on terminal failure** — the same invariant applies to the
  self-assigning **phase processors** (grill-me, clarity, planning, refinement,
  question, revision), not just the scan loop. Every such processor must release
  its claim on **every** terminal exit — success _and_ failure — via the shared
  `releaseClaim()` helper
  ([`claim_release.ts`](../worker/deno/lib/claim_release.ts),), best-effort and
  after posting its failure marker. A claim left dangling on a terminal failure
  path otherwise trips the assigned-without-heartbeat recovery above ~30 minutes
  later and blocks another worker from taking over; the consecutive-failure →
  `needs-human` escalation is the loop's terminating backstop. See the **Release
  the claim on terminal failure** design-principle entry in
  [`DESIGN-PRINCIPLES.md`](../DESIGN-PRINCIPLES.md) for the full rationale and
  the implementing files.
- **All-account claim release for grill-me** — `releaseClaim` only removes the
  **current run's** account, but a grill-me cycle spans several runs across
  different fleet accounts (e.g. Round 1 as `Vibecoderbot`, Round 2 as
  `stsvcbot`). An earlier round's assignee therefore lingered until the
  ~30-minute cross-account recovery cleared it. The grill-me processor's
  hand-off paths (Ready hand-off **and** between rounds) now call
  `releaseAllWorkerClaims()`
  ([`claim_release.ts`](../worker/deno/lib/claim_release.ts)), which clears the
  own account **plus** any **other** assignee that has posted a worker claim
  (`CLAIM_LOCK`) or heartbeat (`VIBE_CODER_HEARTBEAT`) marker — the same
  evidence the cross-account recovery uses — so a human teammate assignee is
  never auto-cleared. A bounded retry (default 2 extra attempts) stops a single
  flaky API call from falling straight through to the slow recovery; if every
  attempt still fails the helper is best-effort (logged, swallowed, never
  throws) and the ~30-minute auto-recovery remains the silent backstop — no
  human is ever flagged.
- **Cross-identity round verification for grill-me** — the same multi-account
  fleet means a peer (`Vibecoderbot`) can post `## Grill-Me Round N` moments
  before another identity (`stsvcbot`) claims the issue. Every check was keyed
  to the current identity's own comments at the time, so the post-run
  verification declared a false
  `## Grill-Me Failed — Claude did not post a Grill-Me round comment`
  immediately below the round it could not see (incident). Before posting that
  marker the processor now calls `hasGrillMeRoundAwaitingReply()`
  ([`grill_me_processor.ts`](../worker/deno/lib/grill_me_processor.ts)), which
  matches the round/final/ready marker from **any** author — the same
  marker-not-account keying as the failure-marker fix. A round that is still
  unanswered makes the run a no-op success; once a human has replied to it the
  round really is missing and the failure is still reported loudly.
- **Cross-identity awaiting-reply gate for grill-me** — the pre-Claude gate had
  the same author-keyed blind spot, so the fix above only cleaned up after the
  event: `stservice` posted Round 1 on an issue and six minutes later, with no
  developer reply in between, `VibeCoderST` claimed it and invoked Claude on the
  unanswered round (incident). The gate now calls the author-agnostic
  `hasGrillMeRoundAwaitingReply()` before invoking Claude, so a peer's
  unanswered round stops the invocation instead of costing one wasted run per
  scan. `countGrillMeRounds()` and `findLatestWorkerRoundTimestamp()` count
  markers from **any** identity for the same reason — `ROUND_NUMBER` continues
  from the peer's round rather than restarting at 1, and the Issue #1878
  override still recognises a developer's explicit `needs-human` removal as
  their "proceed" signal when the pending round came from a peer. Two boundaries
  keep the widened keying safe: a marker counts only when it heads a line, so a
  developer answering with GitHub's "Quote reply" does not re-assert the round
  they just answered; and the #1878 override excludes removals by any fleet
  login (`resolveSuppressionExcludedLogins`), because `verifyOperationalLabels`
  strips `needs-human` under whichever identity is scanning — a peer's strip is
  a fleet action, not consent. `findLatestReadyMarkerTimestamp()` /
  `countReadyMarkers()` are fleet-wide too, so a peer's Ready marker takes the
  Ready path rather than asking the developer to answer questions the last round
  never posed.
- **Reopening after Ready (Issue #1634)** — a Ready comment no longer ends
  grilling for good. The processor reads the issue timeline
  (`getLabelLastAddInfoComplete`, exhaustive because it mutates on the answer)
  for the newest `labeled grill-me` event; when a non-fleet actor applied it
  after the latest Ready comment, grilling reopens and the next round is posted.
  Without such an event — or when the timeline cannot be read — the clean-up
  path runs unchanged (remove `grill-me`, ensure `needs-human`). The stop rule
  then sees only rounds posted since that Ready comment
  (`collectGrillMeRoundsSince`), so a reopened grilling gets the full budget
  again while `ROUND_NUMBER` keeps the issue-wide numbering. "A Ready marker was
  posted" becomes a _count_ comparison at the race guard and the post-Claude
  convergence check, so the inherited Ready comment is not mistaken for a fresh
  one; and the awaiting-reply gate resumes as soon as the reopened grilling has
  posted its own round, so a re-add buys one round rather than an unanswered run
  to the cap.
- **Stop rule: stall guard + runaway ceiling (Issue #1933)** — a round count no
  longer halts a productive grilling. Before each round the processor reads the
  numbered question stems of every **fleet-authored** round posted since the
  latest Ready comment (`grill_me_stall_guard.ts`): the grilling is _stalled_
  when every stem of the latest round, normalised, already appeared in an
  earlier one, and `maxGrillMeRounds` (default `20`) is the runaway ceiling
  whose ceiling-th round is itself the forced final round. The two inputs differ
  on purpose (Issue #2237): rounds are matched by heading marker with no author
  check, so the ceiling counts every marker-carrying round (#1560, #3768) while
  the stall guard — which _acts_ on what it reads — sees only the rounds
  `selectFleetAuthoredRounds` attributes to a fleet account, and an unresolved
  fleet identity yields no stall. Either trigger renders
  `{{FORCED_FINAL_INSTRUCTION}}` into the prompt, which must then post
  `## Grill-Me — Ready for Next Phase` with the trigger line under its TL;DR and
  each open question recorded as a named assumption. Only a forced final round
  that posts no Ready escalates — `## Grill-Me Escalation` plus `needs-human`,
  naming the trigger.
- **Crash cleanup** — trap handler (Deno `crash-cleanup` command) cleans up
  heartbeat files and unassigns the worker from claimed issues on unexpected
  exit, closing the crash window between claim and heartbeat recording.
- **Crash notifications** — alerts operators via GitHub issue comments and
  optional webhooks when the worker exits unexpectedly (Deno
  `crash-notification` command). Rate-limited to prevent spam. Enhanced (751)
  with worker log tail, Claude output tail, work stage tracking, elapsed time,
  and system context (uptime, disk free, memory pressure).
- **Persistent failure state** — failure counts, circuit breaker state, and
  cooldown timers survive restarts, preventing crash-restart loops.
- **Pre-flight quality baseline** — the `quality-helpers` Deno command runs
  `./quality.sh` on the clean repository before making changes. This establishes
  a baseline of pre-existing quality failures, so failure comments can
  distinguish pre-existing issues from ones introduced by the worker.
- **PR blocking alerts** — the `repo-blocked-alert` Deno command alerts
  operators when open PRs block all eligible issues in a repository for an
  extended period (default 24 hours, configurable via
  `REPO_BLOCKED_ALERT_HOURS`). Posts a warning comment on the blocking PR(s)
  suggesting actions: merge, close, or add `ignore-open-prs` label. State
  tracked in `$WORK_DIR/.repo_blocked_state`.
- **Software updates** — the Deno `software-updates` command performs weekly
  checks for Claude CLI and GitHub CLI updates. `--interval` and `--timeout`
  take positive whole seconds; an unreadable value (an empty shell expansion
  such as `--timeout "$UNSET_VAR"`, or a valueless trailing flag) is refused
  with a non-zero exit rather than passed on as `NaN`, and a tool update that
  was attempted and failed also exits non-zero (Issue #1270).

---

## 🔍 2. Issue selection and claiming

### 🔍 Issue discovery: modular issue finder

The issue finder was refactored from a monolithic module into focused Deno
TypeScript sub-modules in [issue_finder.ts](../worker/deno/lib/issue_finder.ts):

| Module                                                    | Purpose                                                                                                  |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [issue_finder.ts](../worker/deno/lib/issue_finder.ts)     | Issue finder orchestration — `find_oldest_issue()`, `find_refinement_issues()`, `find_question_issues()` |
| [issue_query.ts](../worker/deno/lib/issue_query.ts)       | GitHub API queries — issue listing, PR blocking checks, label verification                               |
| [issue_filter.ts](../worker/deno/lib/issue_filter.ts)     | Filtering and sorting — assignee filtering, label filtering, stale label cleanup                         |
| [issue_priority.ts](../worker/deno/lib/issue_priority.ts) | Candidate ranking — label-priority ordering, oldest candidate selection                                  |
| [issue_cache.ts](../worker/deno/lib/issue_cache.ts)       | API response caching — issue and PR list caching                                                         |
| [issue_data.ts](../worker/deno/lib/issue_data.ts)         | Consolidated data fetching — single API call for issue body, labels, comments, state                     |

The system is optimised with batch GitHub API calls to reduce API usage from N×M
calls to N calls per scan cycle, and structured logging for operator visibility
into skip reasons and timing.

#### 📊 Selection flow

```
find_oldest_issue(github_user)
  |
  +-- maybe_shuffle_repos(REPOS[])
  | Randomise repo order for fairness
  |
  +-- FOR EACH repo:               [issue_query.ts + issue_filter.ts]
  |   +-- _collect_label_candidates_for_repo()
  |   |     Query issues by each configured label (ISSUE_LABELS[])
  |   |     No author restriction — the label itself is authorisation
  |   |     Filter: assignee, blocking labels, open PRs, dependencies
  |   |
  |   +-- _collect_work_on_candidates_for_repo()
  |   |     Query issues with work-on label
  |   |     SECURITY: verify label was added by ALLOWED_AUTHOR
  |   |     Filter: same as above
  |   |
  | +-- collectLowPriorityCandidates
  |         Query issues with low-priority label
  |         SECURITY: verify label was added by ALLOWED_AUTHOR
  |         Filter: same as above
  |
  +-- _select_highest_priority()    [issue_priority.ts]
  |     Tier 1 configured-label > Tier 2 work-on
  |       > Tier 2b self-scheduled worker diagnostic > Tier 3 low-priority
  |     A lower tier fires only when every higher tier is empty
  |     across ALL scanned repos (cross-repo global guarantee)
  |     If configured-label search FAILED (API error): no fallback
  |     If configured-labels PR-BLOCKED: use work-on from unblocked repos
  |
  +-- select_oldest_candidate()     [issue_priority.ts]
        Sort all candidates by createdAt ascending
        Return the globally oldest
```

#### 🏷️ Label priority

1. **Configured labels** (`ISSUE_LABELS[]` from `.config.json`) — highest
   priority. No author restriction; the label itself is authorisation. **Array
   order determines priority:** the first label in the array has the highest
   priority. Since the canonical configured set is `["top-priority"]` — the
   legacy `help wanted` and `claude` labels were retired. Within the same label,
   the oldest issue wins. This is implemented via zero-padded label index
   prefixes during candidate collection
   (`_collect_label_candidates_for_repo()`), enabling lexicographic sort to
   respect label order.
2. **Work-on label** — medium priority. Must be added by an allowed author
   (verified via the GitHub timeline API by `wasLabelAddedByAllowedAuthor()` in
   [issue_query.ts](../worker/deno/lib/issue_query.ts)). **Fleet-worker
   exclusion:** in a multi-account fleet the worker's own login is required in
   `allowed_authors` for PR-dedup, so the discovery collectors pass their
   `fleetWorkerLogins` set into the gate and any reserved discovery label
   (`top-priority`/`work-on`/`low-priority`) whose most-recent adder is a fleet
   worker is treated as untrusted and stripped — mirroring the operational-label
   backstop (`verifyOperationalLabels`,). **Cache may deny, never grant:** the
   file-backed timeline cache can short-circuit the gate only to a `false`
   (untrusted) result. A cached entry that _would_ grant trust is re-confirmed
   against API-backed timeline data: the current iteration's GraphQL label-add
   batch, or the paginated REST fallback. A tampered-with file-cache entry under
   `TMPDIR` cannot by itself make an attacker-applied `work-on` look trusted.
   The same timeline owner backs the untrusted-`work-on` hand-off
   (`strip_untrusted_work_on.ts`), which adds `needs-human` and names the adder
   publicly, but never removes `work-on` (Issue #2734). 2b. **Self-scheduled
   worker diagnostic** — no label at all. An issue the worker auto-filed about
   itself, in its own repo, carrying a recognised provenance marker, is
   claimable on that provenance alone
   ([collect_self_diagnostic_candidates.ts](../worker/deno/lib/collect_self_diagnostic_candidates.ts),
   [self_diagnostic_provenance.ts](../worker/deno/lib/self_diagnostic_provenance.ts)).
   **Nothing is self-labelled** — the reserved-label guards are untouched and
   `top-priority`/`work-on` stay human-only. Four signals must agree (repo,
   marker, fleet author, and the filing attestation — issue number plus a digest
   of the filed title and body — that the worker's own filer wrote to the audit
   chain, read only from a journal that reconciles with its anchor —
   [self_diagnostic_attestation.ts](../worker/deno/lib/self_diagnostic_attestation.ts),
   Issue #1277); the tier is capped at
   `self_schedule_diagnostics_max_in_flight`, its decisions are written to the
   audit chain under the `self-schedule-diagnostic` verb and announced on the
   issue, a permanently-blocked diagnostic is escalated with `needs-human`, and
   `self_schedule_diagnostics_enabled: false` restores the previous behaviour. A
   run-failure issue is self-scheduled only once its body's Source line or a
   fleet follow-up occurrence line names a (public) source; an issue whose every
   occurrence was withheld (private source repo) waits for `work-on` (Issue
   #4462). See
   [Self-scheduled worker diagnostics](workflows/issue-processing.md#-self-scheduled-worker-diagnostics-tier-2b).
3. **Low-priority label** — idle-time tier. Selected only when **no** eligible
   configured-label, `work-on` or self-scheduled diagnostic candidate exists in
   **any** scanned repo. Implemented in
   [collect_low_priority_candidates.ts](../worker/deno/lib/collect_low_priority_candidates.ts)
   and integrated by
   [find_oldest_issue.ts](../worker/deno/lib/find_oldest_issue.ts) and
   [issue_priority.ts](../worker/deno/lib/issue_priority.ts). Same
   allowed-author check as `work-on`. See
   [Issue selection priority](workflows/issue-processing.md#-issue-selection-priority).
4. **Idle-task label** — lowest tier. Implemented in
   [collect_idle_task_candidates.ts](../worker/deno/lib/collect_idle_task_candidates.ts).
   **Origin trust:** unlike the three tiers above, `idle-task` is the one
   discovery label the worker may self-apply, so fleet logins stay _trusted_
   here instead of being excluded. The claim is honoured under the standard OR
   gate — the most recent `idle-task` add was by a trusted login
   (`allowed_authors` ∪ own login ∪ `fleet_pr_authors`) **or** the issue was
   filed by one — followed by the same `verifyWorkOnContentIntegrity()` TOCTOU
   check the lower tiers run. An untrusted actor with triage permission applying
   `idle-task` to an issue they authored themselves is rejected, so
   attacker-supplied content can no longer start a billed issue→PR run.

**Operational dispatch labels require a trusted label adder.** The label-based
discovery path
([find_issues_by_label.ts](../worker/deno/lib/find_issues_by_label.ts)) drives
the privileged refinement, grill-me, quorum, planning, question, and revision
phases. For these operational dispatch labels (`refine-issue`, `grill-me`,
`quorum`, `planning`, `question`, `needs-revision`) the label **adder** must
always be on the allowlist — a trusted issue author is **not** sufficient (AND
gate). Otherwise a non-allowlisted actor with triage (label-applying) permission
could apply an operational label to a trusted-authored issue and steer the
worker into a privileged automation phase (broken access control, A01:2025). For
any other label the original OR gate applies (trusted issue author **or**
trusted label adder). The set is resolved from config by
`requiresLabelAdderTrust()` in
[operational_dispatch_labels.ts](../worker/deno/lib/operational_dispatch_labels.ts).

Every label declared in `custom_label_prompts`
([Custom Label Prompts](CONFIGURATION.md#%EF%B8%8F-custom-label-prompts)) joins
that set (Issue #847). A custom label dispatches a privileged automation phase
with an operator-supplied prompt, so it is gated exactly like `planning`: the
adder must be on the allowlist, the comparison is case-insensitive, and an add
that cannot be attributed to anyone fails closed (the issue is skipped, never
handed to another handler as a plain descriptive label). The same labels are
treated as operational by `verifyOperationalLabels()`
([label_security.ts](../worker/deno/lib/label_security.ts)) in all four
discovery collectors, so an untrusted actor's add is stripped on those paths
too, and as reserved by the creation-time filters in
[github.ts](../worker/deno/lib/github.ts) so the worker's own creation paths
never apply one. A label the worker legitimately raises itself (`idle-task`,
`security`, `severity:…`) cannot be remapped at all — the config validator
refuses the collision at load, so making custom labels reserved can never strip
a label the worker needs. With no mappings configured the set is the same six
labels as before.

**A PR-producing label route also gets the `work-on` eligibility gates** (Issue
\#937). The operational dispatch labels above _answer_ an issue and remove their
own label when they finish, so re-dispatch stops itself. A custom label does
not: it stays on the issue, and `unassign_on_pr_created` hands the issue back
unassigned, so the next cycle re-ran the whole implementation pipeline against
the PR the previous cycle had just raised. `findIssuesByLabel` therefore takes
an opt-in `gateNewWork`, which runs the sequence
[collect_work_on_candidates.ts](../worker/deno/lib/collect_work_on_candidates.ts)
runs, factored into
[new_work_eligibility.ts](../worker/deno/lib/new_work_eligibility.ts) so both
routes call the same helpers: stale-failure-label cleanup and the blocking-label
filter, then milestone occupancy, the closed/merged-PR block with its trusted
re-label escape hatch, the open-PR block with `ignore-open-prs`, and dependency
blocking. The production wiring passes it for the custom-label row only, along
with the retry-cooldown filter, and records a cooldown when a gated dispatch
produces no work. The `work-on` content-integrity (TOCTOU) check stays with
`work-on`: it verifies an issue against an approval snapshot only the `work-on`
approval flow captures.

Issues are **excluded** from selection if they carry any of: `refine-issue`,
`planning`, `question`, `needs-human`, `backtesting`. A leftover `failed` is
stripped instead (Issue #4158). retired the standalone `needs-clarification`
label and folded the clarification handoff onto `needs-human`.

The `needs-human` label is the worker's escalation signal: when Claude
determines an issue cannot be completed autonomously (e.g. it needs credentials
only a human can grant, or a product decision only a human can make), it adds
`needs-human` and a comment, then stops. Discovery skips the issue on every
subsequent scan until a human removes the label. The worker **never**
self-applies `top-priority`, `work-on`, or any other reserved workflow label for
this purpose — `needs-human` is its only escalation channel. See
[issue-processing.md — Worker escalation via `needs-human`](workflows/issue-processing.md#-worker-escalation-via-needs-human).

#### 🔎 Filtering criteria

Each candidate issue is checked by functions in
[issue_filter.ts](../worker/deno/lib/issue_filter.ts) and
[issue_query.ts](../worker/deno/lib/issue_query.ts):

| Filter                           | Function                                        | Module             | Behaviour                                                                                                                                                                                |
| -------------------------------- | ----------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Assignee**                     | `filter_issues_by_assignee()`                   | issue_filter       | Must be unassigned or assigned to the current worker (multi-worker safe)                                                                                                                 |
| **Blocking labels**              | `build_issue_filter_jq`                         | issue_filter       | Exclude `refine-issue`, `planning`, `question`, `needs-human`, `backtesting` (never `failed`, Issue #4158)                                                                               |
| **Open PR blocking**             | `get_blocking_pr_for_issue()`                   | issue_query        | Milestone-aware: only blocked by PRs targeting the same milestone branch                                                                                                                 |
| **Ignore-open-prs bypass**       | `has_ignore_open_prs_label_by_allowed_author()` | issue_query        | Bypass open PR blocking when label added by allowed author                                                                                                                               |
| **One issue per repo/milestone** | `is_milestone_occupied`                         | issue_filter       | Only one issue per repo/milestone can be in-progress at a time                                                                                                                           |
| **Milestone behind default**     | `milestonePacedUntil()`                         | milestone_presync  | Skips every issue of a milestone whose branch ledger is pacing the next merge attempt — an open attempt, a wedged resolution gate (Issue #2388) or a spent conflict budget (Issue #1780) |
| **Forward dependencies**         | `has_unmet_dependencies()`                      | dependency_checker | Blocked if any `Depends on` / `Blocked by` issue is open, or is closed in another still-open milestone (Issue #2173)                                                                     |
| **Parent blocking**              | `has_open_sub_issues()`                         | dependency_checker | Blocked if parent has open child issues (task list items); a failed native sub-issues lookup also counts as blocked rather than as "no children" (Issue #3321)                           |
| **Stale label cleanup**          | `clean_stale_labels_for_reopened_issues`        | issue_filter       | Removes `failed-once` from reopened issues and a leftover `failed` always (Issue #4158)                                                                                                  |

#### 🔗 Dependency-chain promotion

A candidate the **Forward dependencies** filter above blocks is not simply
dropped. Discovery hands each blocked `configured-label` or `work-on` candidate
that actually names a blocker (`noteChainBlocked` skips an entry with none) to
`resolveChainPromotions()` in
[dependency_chain_promotion.ts](../worker/deno/lib/dependency_chain_promotion.ts),
a pure function: it takes a snapshot of the open issues in the monitored repos
plus the blocked candidates, and returns promotions, unworkable roots and
fleet-working roots. It performs no I/O, so it is fully unit-testable.

The walk is breadth-first over each blocked issue's `Depends on` / `Blocked by`
references, with a seeded visited set — a cycle therefore terminates and
promotes nothing _on the cycle_ rather than looping, while members off the cycle
are still promoted normally. A chain member that is **open, itself unblocked,
carries a discovery label and is unassigned** is promoted to the blocked issue's
tier; a member that is still blocked is walked _through_ but not promoted. When
two blocked issues share a chain member, the **highest** tier wins and the
promotion is emitted once.

[apply_chain_promotions.ts](../worker/deno/lib/apply_chain_promotions.ts)
applies the result to the tier candidate lists. A `configured-label` promotion
pulls from the `work-on`, `low-priority` and `idle-task` lists; a `work-on`
promotion pulls from `low-priority` and `idle-task`. **Promotion changes rank,
never eligibility** — a promoted issue keeps its repo, labels and discovery
`source`, and an issue that is a candidate at no tier is left alone. No label is
written: the worker cannot apply `top-priority` (label security strips reserved
labels the worker adds), so the promotion lives in memory for a single scan.
When no candidate is blocked, the snapshot is never built.

Each promotion is logged by `logDependencyPromoted()` in
[issue_finder_logger.ts](../worker/deno/lib/issue_finder_logger.ts):

```text
[issue-finder] promoted-dependency=<owner/repo>#<N> for #<M>
```

`<N>` is the chain member being promoted and `<M>` the blocked issue that pulled
it up. The blocked-candidate counter is **unchanged** by promotion:
`configured-label-blocked=N` on the `selection-reasoning` line still counts
every blocked candidate recorded that scan — the label _and_ work-on collectors
both feed `allBlockedDetails` — whether or not a chain yielded a promotion, so
the two lines stay independently readable. The `blocked=` field lists
configured-label skips first and drops other entries first once it would pass
1024 characters, so a truncated log line still names why a top-priority issue
was skipped (Issue #4362). The counter itself stays the full count. That counter
rides `logSelectionReasoning`, which only fires when an issue was selected and
its source was not `configured-label`, so a scan that selected nothing prints no
counter at all.

A root the fleet cannot work is classified instead of retried, and returned on
`SelectionResult.unworkableChainRoots` (see
[issue_priority.ts](../worker/deno/lib/issue_priority.ts), populated in
[find_oldest_issue.ts](../worker/deno/lib/find_oldest_issue.ts)):

| `ChainRootReason`        | Meaning                                                             |
| ------------------------ | ------------------------------------------------------------------- |
| `cross-repo-unmonitored` | The blocker lives in a repo this fleet does not monitor             |
| `needs-human`            | The blocker carries `needs-human`                                   |
| `backtesting-routed`     | The blocker carries `backtesting`, so the backtesting fleet owns it |
| `assigned`               | A non-fleet account holds the blocker (login in `detail`)           |
| `no-discovery-label`     | The blocker carries no discovery label                              |

Those five become the root sentence of the blocked issue's gate comment — see
[Naming the gate on a held issue](#-naming-the-gate-on-a-held-issue). A root
assigned to a **fleet** account is not unworkable: it is returned as a
fleet-working root, and the gate comment names the dependency without a root
sentence. Unlike `promoted-dependency=`, its
`[issue-finder] chain-root-in-progress repo=… issue=#N assignee=…` line is
**debug-gated** — it is written only with `ISSUE_FINDER_DEBUG=true`. A root
missing from the snapshot is skipped silently: an unreadable chain is never
reported as a fault.

#### 🎯 Milestone-aware PR blocking

For **milestone issues**, only PRs targeting the same milestone branch are
blocking. This allows parallel work on different milestones within the same
repository. For **non-milestone issues**, only PRs targeting the default branch
are blocking.

#### 🔒 One issue per repo/milestone enforcement

The `isMilestoneOccupied()` function in
[issue_filter.ts](../worker/deno/lib/issue_filter.ts) ensures that only one
issue per repository (or per milestone within a repository) is being worked on
at any given time. This prevents conflicts from concurrent changes to the same
codebase area. The check is **fleet-aware**: a work stream is occupied when an
issue in it is assigned to **any account the fleet operates** — the current
host's login plus `fleet_pr_authors` and `service_accounts`, resolved by
`resolveFleetMaintenanceAuthorSet()` — so in a multi-account fleet
(`Vibecoderbot`, `stsvcbot`, …) a sibling host's assignment also occupies the
stream and a second host will not start the same issue.

The rule binds the **lower tiers only** (Issues #2530, #2532). `top-priority`
and `work-on` are work a human has asked for now, so their claim joins a busy
stream in its own fresh per-issue conversation: `collect_label_candidates.ts`
and `collect_work_on_candidates.ts` apply no occupancy check, and the
idle-decision census and idle-detect audit count such an issue under its tier
instead of `stream_occupied`. `low-priority`, `idle-task`, the self-diagnostic
tier and the custom PR-producing labels (`new_work_eligibility.ts`) still
serialise one issue per stream. This host's own slots are kept apart regardless
— `BlankStreamLockRegistry` (`stream_lock.ts`) refuses a second no-milestone
issue of the same repository, and `InFlightRepoRegistry` (`in_flight_repos.ts`)
holds one `(repo, milestone)` stream per slot. The census counts what that
blank-stream lock refuses as `stream_occupied` for every tier (Issue #2800). The
fleet-wide stream lock (Issue #2334) is not that guard for these two tiers —
`claimIssue` is told the claim is shareable and proceeds — so an issue the slot
registry refuses is held out of that slot's next scan by `scanExcludedIssues`
until the sibling run releases it.

Human assignees are **never** counted. The match set is deliberately not
`config.allowedAuthors`: that is a permission list ("whose issues may we work
on?") which legitimately contains humans, and resolving the fleet from it let a
single human-assigned issue park a whole work stream. Locking and scheduling
exist only between Vibe Coders — see
[Design Principles](../DESIGN-PRINCIPLES.md#locking-and-scheduling-exist-only-between-vibe-coders).

#### 📦 Issue data consolidation

[issue_data.ts](../worker/deno/lib/issue_data.ts) fetches issue body, labels,
comments, and state in a single API call instead of 9–12 separate calls. Helper
functions extract individual fields from the cached response.

#### 🗄️ Issue caching

[issue_cache.ts](../worker/deno/lib/issue_cache.ts) caches GitHub issue and PR
list API responses to reduce API call volume during scan cycles. Functions like
`cached_gh_issue_list_all()` and `cached_gh_pr_list_all()` serve cached results
when available, falling back to live API calls when the cache has expired.

The cached JSON carries untrusted issue and PR bodies and is read back into
agent prompts, so every string value is redacted on the way in and each entry is
written `0600` into an ownership-checked `0700` directory — wherever that
directory sits, temporary root or work volume (Issue #1261). A directory another
account could have written to disables the cache entirely rather than serving a
planted entry.

#### 🔄 Repo scanning order

Repositories are shuffled by default (`SHUFFLE_REPOS=true` via
[array_utils.ts](../worker/deno/lib/array_utils.ts)) to prevent starvation. When
`SHUFFLE_REPOS=false`, the configured order is preserved.

### 🤝 Issue claiming: `worker/deno/lib/claim_issue.ts`

[claim_issue.ts](../worker/deno/lib/claim_issue.ts) implements atomic issue
claiming with verification:

1. **Assign** — `gh issue edit --add-assignee $github_user`.
2. **Wait** — 2-second delay for GitHub's eventual consistency.
3. **Verify** — re-read assignees via `gh issue view --json assignees`.
4. **Decide:**
   - **No assignees** → claim failed (assignment may have failed silently).
   - **Single assignee = current worker** → claim succeeded (exclusive
     ownership).
   - **Single assignee = someone else** → claim failed (another worker won).
   - **Multiple assignees (contested)** → alphabetical tie-break: sort all
     assignees alphabetically; the first wins. The loser unassigns itself and
     backs off.

This deterministic tie-breaking ensures exactly one worker processes each issue,
even when multiple workers claim simultaneously.

---

## 👀 3. PR monitoring

### 🔍 PR discovery

PRs are discovered by **author** — the worker queries for open PRs authored by
its configured GitHub user (`gh pr list --state open --author $github_user`).
Every worker sharing the same GitHub account sees the same set of open PRs.

The discovery scan iterates through all configured repositories (shuffled for
fairness).

### 🔎 Live PR state at the claim point (`pr_live_state.ts`, Issue #1774)

That listing is cached for ten minutes (`issue_cache.ts`), so a PR closed after
it was taken still looks open to every pass that reads it — the only freshness
check any of them made was "does the head branch still exist on origin".
VibeCoder#1732 was closed as superseded and, eight minutes later, the CI-fix
pass claimed it from the cached listing and started writing to it. All four PR
passes — **CI fix**, **review feedback**, **merge conflict** and **auto-merge**
— therefore reach `readPrLiveState(repo, prNumber, gh)` at their claim point,
before the first write: one `gh pr view --json` call, no cache, for the five
fields `state,mergeable,autoMergeRequest,mergeStateStatus,reviewDecision`. The
two processors call it directly through `guardPrStillOpen`; the drain and the
sweep take it as a **required** injected seam, wired to the same function in
`run_core_production_deps.ts`, so neither can be left unguarded by omission. A
`CLOSED` or `MERGED` PR is skipped with `skipped: PR closed` /
`skipped: PR merged` naming the repo and the number, and no push, comment or
label follows. An unreadable state is **never** treated as open: it logs
`skipped: PR state unknown` at WARN and skips the PR for this cycle only — no CI
retry is recorded, no conflict attempt is opened and no merge is tried, so the
next scan gets the PR back with its budget intact. The listing cache is
unchanged; the cost is one round trip on the path that was about to spend an
agent run.

The same round trip carries GitHub's live `mergeable` verdict (Issue #2307), so
the **merge-conflict drain** also learns that a PR another host or a human
already merged in is no longer conflicting. A live `MERGEABLE` is skipped as
`not-conflicting`, and a `mergeable` GitHub is still recomputing is skipped as
`scan-error` at stage `mergeable-state` — both before the lease, the clone and
the agent, and both counted in the `merge_conflict_pass=` summary.

```mermaid
flowchart LR
    L["🗂️ Cached listing<br/>(≤10 min old)"] --> V{"🔎 gh pr view<br/>--json (six fields)"}
    V -->|OPEN| M{"🔀 mergeable?<br/>(merge-conflict drain)"}
    V -->|CLOSED / MERGED| S["⏭️ skipped: PR closed/merged"]
    V -->|unreadable| U["⚠️ skipped: PR state unknown<br/>(retry next cycle, budget intact)"]
    M -->|CONFLICTING| W["✍️ Claim: lock, comment,<br/>agent, push"]
    M -->|MERGEABLE| N["⏭️ skipped: not-conflicting"]
    M -->|UNKNOWN| E["⚠️ skipped: scan-error<br/>stage=mergeable-state"]
    style W fill:#2d6a4f,stroke:#1b4332,color:#fff
    style S fill:#adb5bd,stroke:#6c757d,color:#000
    style N fill:#adb5bd,stroke:#6c757d,color:#000
    style U fill:#e9c46a,stroke:#b08968,color:#000
    style E fill:#e9c46a,stroke:#b08968,color:#000
```

### ⏱️ Timeout wrappers (`worker/deno/lib/gh_wrapper.ts`, `worker/deno/lib/git_timeout.ts`)

All GitHub CLI and git operations are wrapped with configurable timeouts to
prevent indefinite hangs:

| Wrapper           | Default timeout                                | Source                                              |
| ----------------- | ---------------------------------------------- | --------------------------------------------------- |
| `runGitCommand()` | 60s (120s for merge/rebase)                    | [git_timeout.ts](../worker/deno/lib/git_timeout.ts) |
| `spawnGh()`       | 60s (`api`, `issue view`); 600s (`repo clone`) | [gh_timeout.ts](../worker/deno/lib/gh_timeout.ts)   |
| `safeGhCommand`   | 60s                                            | [gh_wrapper.ts](../worker/deno/lib/gh_wrapper.ts)   |

`spawnGh` applies that table when the caller passes no timeout and no signal.
`runGitCommand`, `spawnGh` and `runWithTimeout` then clamp the budget to the
time left before the run timeline's finish. Once the finish has passed and a
hard kill is known, the budget is clamped to 300 s before that kill so wrap-up
can still run. With no hard kill known, the requested budget is kept, because
refusing the spawn would stop the WIP push, the claim release and the hooks. A
budget that clamps to nothing is refused before the process starts. After a
timeout, the child has a capped grace to exit on SIGTERM; if it does not, the
chokepoint logs `kill of <command> did not complete within <N>s` and returns a
timed-out result (Issue #4247). With no timeline set, the budgets stay the
values in the table.

Helper functions let callers distinguish timeouts from other failures. This
prevents a single hung `git push` or `gh api` call from blocking the entire
worker run.

`runGitArgv()` is the adapter for the worker's **generic argv pass-through
runners** — the injected runners that take a full `["git", …]` argv, binary
included, and spawn its head (Issue #1553). Those runners are handed argv built
in other modules, so the `git spawn chokepoint` quality check cannot tell from
the file whether `git` reaches them; it therefore fails the build on any
argv-head spawn (`new Deno.Command(cmd[0]!, { args: cmd.slice(1) })`) in a
module that does not import `git_timeout.ts`. Delegating is one line:

```ts
if (cmd[0] === "git") return await runGitArgv(cmd);
```

```mermaid
flowchart LR
    C["Caller argv<br/>(built in another module)"] --> R["Generic runner<br/>cmd[0] + cmd.slice(1)"]
    R -->|"cmd[0] === 'git'"| G["runGitArgv → runGitCommand"]
    R -->|"cmd[0] === 'gh'"| H["spawnGh"]
    R -->|other binary| D["Deno.Command"]
    G --> T["timeout · audit journal · work-volume fault"]
    style G fill:#2d6a4f,stroke:#1b4332,color:#fff
```

### 🚦 Rate-limit aware retry (`worker/deno/lib/retry.ts`)

[retry.ts](../worker/deno/lib/retry.ts) provides intelligent retry logic:

- **`is_rate_limit_error()`** — detects HTTP 429, `X-RateLimit-Remaining: 0`,
  and "rate limit exceeded" messages.
- **`extract_retry_after()`** — reads the `Retry-After` header and caps the wait
  at 3,600 seconds.
- **Distinct exit code** — returns exit code 223 for rate-limit exhaustion
  (distinct from transient errors), so callers can take appropriate action
  (e.g., exit the run loop rather than burning retries).

### 💬 Feedback detection: `worker/deno/lib/pr_comments.ts`

[pr_comments.ts](../worker/deno/lib/pr_comments.ts) checks three types of
feedback:

| Type                               | API endpoint                        | Authorisation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Inline review comments**         | `repos/{repo}/pulls/{pr}/comments`  | Authorised commenters: process immediately. Others: require a thumbs-up reaction **from an authorised user** (a bare `+1` count is not trusted, since any user can self-react).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Issue/discussion comments**      | `repos/{repo}/issues/{pr}/comments` | Same as review comments, and a comment with no visible text once HTML comments are removed (for example a review round's `vibe-review-claim` marker) is never actionable (Issue #4673); the fleet PR babysitter's attempt record (the line "Babysitter repair recorded." and one `vibe-babysitter-attempt` marker), posted by a fleet account or a GitHub App, is not actionable either (Issue #5150); the babysitter's handoff (a `needs-human-escalation` dedup marker line followed by `<!-- vibe-babysitter-handoff -->`), posted by a fleet account or a GitHub App, is not actionable (Issue #5662), so an outstanding `CHANGES_REQUESTED` review is reached in its place. |
| **PR reviews** (CHANGES_REQUESTED) | `repos/{repo}/pulls/{pr}/reviews`   | Authorised commenters and `trusted_review_bots` only (Issue #185) — anyone can review a PR, and the body goes straight into the feedback prompt. Only each reviewer's latest review counts, whatever commit it was left on (Issue #2697).                                                                                                                                                                                                                                                                                                                                                                                                                                        |

**Scan order** (Issue #5672) — per PR the scan returns inline review comments,
then people's top-level comments, then outstanding `CHANGES_REQUESTED` reviews,
then GitHub Apps' top-level comments (a `[bot]` login such as
`github-actions[bot]`, or an exact known bot; a login that only starts with a
bot name, such as `cursorjoe`, stays a person). A passing Dependency Review
summary would otherwise take the run ahead of an open change request. A person's
comment keeps its place ahead of the review, and with no actionable review the
App's comment is still returned.

**Processed-comment tracking** — comments are marked as processed by adding an
"eyes" (👀) reaction. The discovery query returns every comment with its `eyes`
count, and the scan resolves the _reactor_ before skipping one: only a 👀 from
the fleet means "already processed" (Issue #1249, finding 5). A count alone
would let any account, with no repository permission, retire a comment from the
scan for good. PR reviews use dismissal instead of reactions, but only once the
run retires the review (Issue #3383) — never at claim time. A review in flight
is instead guarded by a claim comment's lease line (`PR_COMMENT_CLAIM_LEASE`,
see [pr_review_claim_lease.ts](../worker/deno/lib/pr_review_claim_lease.ts)),
not a reaction: a review has no reactions endpoint of its own.

**Latest review wins** (Issue #2697) — the scan reads every page of reviews
(`gh api --paginate`) and keeps each reviewer's latest submitted review, so a
`CHANGES_REQUESTED` review is retired by its dismissal or by the same reviewer's
later `APPROVED` or `CHANGES_REQUESTED` review, never by the head moving.
`PENDING` drafts and every `COMMENTED` review do not count — GitHub keeps
`reviewDecision` at `CHANGES_REQUESTED` after a Comment review. Each change
request it skips is logged at info with the reason; see
`selectOutstandingReviews` in
[pr_feedback_supersede.ts](../worker/deno/lib/pr_feedback_supersede.ts).

**Staleness check** (Issues #2702 and #4510) — a `CHANGES_REQUESTED` review is
no longer superseded by any commit (Issue #4510). The head moving, a base merge,
a bot's formatting or version bump, and any fleet or CI-fix commit all leave it
outstanding. Only two things retire it: its dismissal (the processed marker,
which is what stops a handled review being processed twice), and the same
reviewer's later `APPROVED`, `DISMISSED` or `CHANGES_REQUESTED` review (Issue
\#2697). A live, fleet-authored claim lease holds a review rather than retiring
it (Issue #3383): the scan skips a review a live lease covers, and only a lapsed
lease — the run timed out, crashed or went silent — makes it actionable again.
The history explains the rule. Under the old `commit_id !== head` rule, a base
merge and a version bump on GRQ#5032 moved the head after the owner's review and
hid it. Issue #2702 then skipped a review once a fleet fix commit landed after
its `submitted_at`, but on NEAT-AI-Discovery#2443 a CI-fix commit counted as
answering the review when nothing had answered it. CI-fix pushes are
single-parent fleet commits that never reply to a review, so no commit can
retire one. No commit history is read for reviews any more: the scan makes no
`pulls/{pr}/commits` call for them. `isFleetAnswerAfter` in
[pr_feedback_supersede.ts](../worker/deno/lib/pr_feedback_supersede.ts) is now
used only by the comment fleet-push supersession below.

**Superseded by a fleet push** — a trusted comment is also deferred when the PR
head was pushed by a **fleet login** _after_ the comment was written and within
the cool-off window (`FLEET_PUSH_COOL_OFF_MS`, 15 minutes; see
[pr_feedback_staleness.ts](../worker/deno/lib/pr_feedback_staleness.ts)). Two
hosts maintaining the same PR otherwise both act on the same feedback — one via
its CI-fix claim, the other via the comment — and the second run works against a
branch head that moved underneath it. The deferral expires with the window, so
feedback the push did not address is reconsidered by a later scan. A **human's**
push never defers a comment.

**Self-loop prevention** — comments by the PR author (the worker's own account)
are skipped to prevent infinite feedback loops.

**Fleet-push supersession (Issue #211)** — the fleet maintains the same PR from
several hosts, so a comment can be answered by a sibling before this host gets
to it. Once a comment is otherwise actionable,
[`pr_feedback_supersede.ts`](../worker/deno/lib/pr_feedback_supersede.ts) reads
the PR head commit once and drops the comment when a **fleet account pushed that
head after the comment was written**, and that push is still inside the
`FLEET_PUSH_COOL_OFF_MS` (15 minute) window. The window matters: without an
expiry a single fleet push would suppress the comment for as long as that head
stood, so genuine feedback the push did not address would starve instead of
being reconsidered by a later scan. Unknown state — no `created_at`, an
unreadable head commit, an unparseable date — is never treated as superseded, so
genuine feedback is not silently dropped.

### 🔄 Feedback processing flow

When a comment is found:

1. **Set up** — update GitHub status, set terminal title, validate comment body
   size.
2. **Sync branch** — `sync_feature_branch_with_default()` merges the base branch
   into the feature branch (never a rebase, Issue #2807) to prevent merge
   conflicts; a conflicting merge is aborted and the branch left as it was.
3. **Build prompt** — assemble a `pr_feedback` prompt template with the comment
   body, repo quality instructions, and custom instructions.
4. **Run Claude** — `run_claude_with_retry()` with timeout and rate-limit
   handling.
5. **Quality check** — if changes were made, run `./quality.sh`; retry via
   Claude if it fails.
6. **Push** — `push_unpushed_commits()` with self-healing for push rejections.
7. **Mark processed** — add eyes reaction for a comment; for a review, post a
   reply and dismiss it only once the run retires it (Issue #3383) — a review
   claimed but not yet retired stays undismissed, guarded by its claim comment's
   lease instead.

For an authorised `CHANGES_REQUESTED` review (`pr_review`), the worker also runs
the disposable verifier after committing and formatting, before pushing (Issue
\#3784). The agent of that pass does not push: its spawn denies `git push`,
`gh pr merge` and `gh api` both as typed and in the `rtk`-prefixed form RTK's
hook rewrites them to (`rtk git push`), and the feedback prompt tells it to
commit and cite each fix instead (Issue #5571). The verifier supplies the
complete earlier problem/Fix pairs and requires one evidenced `fixed` verdict
per numbered finding. Missing, duplicate, `partly` or `not fixed` verdicts
become blocking findings. An unavailable verifier does not block this path: it
is logged as not checked, the fix is pushed, and the fleet review of the pushed
head decides (Issue #4509). One correction turn is allowed for a blocked
verdict; a remaining block keeps the review outstanding and charges a failed
attempt. The PR stays armed for auto-merge: GitHub holds the merge on the
outstanding review, and PRs do not merge until they have a review approval and
CI is green (Issue #4291). A push-recovery merge gets a fresh verdict before its
retry push. Ordinary inline and issue comments retain their existing flow. The
fleet reviewer applies the same verdict check before posting its review.

The verifier judges the rebuilt description from the branch's archived summary
and facts, using the same ownership/adoption checks and body builder as
publication (Issue #3982). It does not edit GitHub or resolve evidence images.
An ineligible body stays live and its reason is logged; a build error blocks
verification. If a hold remains and the branch has exactly zero unpushed
commits, the worker still refreshes the description before recording the hold. A
failed measurement or outstanding local commit skips that refresh. The sync's
remote-head guard remains in force, as do the failed attempt and the outstanding
review.

### 📏 How "did we push?" is answered (Issue #211)

`commitAndPushPending` reports `finalUnpushedCount`, and every processor treats
`0` as "the work landed". That count is measured against **this branch's own
remote head**, resolved by
[`git_remote_head.ts`](../worker/deno/lib/git_remote_head.ts):
`refs/remotes/origin/<branch>` when the clone keeps one, otherwise
`git ls-remote --heads origin <branch>`.

The count used to be `git rev-list --count HEAD --not --remotes=origin`, which
answers "commits ahead of the default branch" whenever no remote-tracking ref
exists for the branch — a single-branch clone never gains one, even after a
successful `git push -u`. A good push then reported
`commitsPushed=4 finalUnpushedCount=4`, which triggered a pointless recovery, a
"please check the branch status" comment to a human, and a `merge-conflict`
label on a mergeable PR.

```mermaid
flowchart TD
    A[commit pending work] --> B[push unpushed commits]
    B -->|rejected non-fast-forward| C[recover: fetch, merge,<br/>plain push, confirm]
    C -->|failed| E[log recoveryStep + git stderr]
    B --> D{count vs the branch's<br/>own remote head}
    C -->|recovered| D
    D -->|0| F[push confirmed]
    D -->|> 0| E
    D -->|cannot determine| G[error: fail loud,<br/>never a silent 0]
    style F fill:#2d6a4f,stroke:#1b4332,color:#fff
    style E fill:#9d0208,stroke:#6a040f,color:#fff
    style G fill:#9d0208,stroke:#6a040f,color:#fff
```

A failed recovery logs the step that failed (`recoveryStep`) and git's own
stderr (`detail`) — the merge-conflict pass asks git for the rejection reason
with a dry-run push — so a genuine push failure is diagnosable from the log
alone.

The same remote head governs the **branch-update pass**: `updatePrBranch`
fast-forwards the PR branch onto its remote head before deciding whether it is
behind or conflicted, and refuses loudly — with a distinct error, not a conflict
verdict — when the local branch is ahead of that head, because those commits are
unpushed work the pass would otherwise push over. Judging a reused clone's stale
local branch is what produced a conflict verdict for a PR GitHub reported as
mergeable.

### 🔤 Spelling and quality fix flow

`find_failed_pr_checks()` discovers spelling check failures on open PRs:

1. Lists open PRs authored by the worker.
2. Queries check runs for each PR (`repos/{repo}/commits/{branch}/check-runs`).
3. Shortlists failed checks whose **name** matches
   `spell|cspell|typo|codespell`, then confirms each one by the **step that
   actually failed** — see
   [Routing by failed step](#routing-by-failed-step-issue-1579).
4. Fetches check annotations (file paths and messages).
5. Passes annotations to `work_on_spelling_failure()`, which uses the
   `spelling_fix` prompt template.

#### Routing by failed step (Issue #1579)

A GitHub Actions **job** bundles many steps under one check name. NEAT-AI-core's
`Scripts & spelling` job runs bats _and_ codespell, so its name matched the
spelling pattern while its failing step was `Run bats (tests/scripts)` — the
spelling fixer found no spelling annotations and posted "no changes needed"
twice while the bats failure went unfixed.

`resolveCheckFixRoute()` (`worker/deno/lib/pr_ci_checks.ts`) therefore routes on
the step, not the name:

```mermaid
flowchart TD
    A["Failed check"] --> B{"Name looks<br/>spelling-related?"}
    B -- no --> CI["CI-fix route<br/>(no extra API call)"]
    B -- yes --> C["resolveFailedStepName()<br/>check-run → Actions job → failed steps"]
    C -- "every failed step is codespell / cspell / typos" --> SP["Spelling route"]
    C -- "any other failed step" --> CI
    C -- "no resolvable step (not Actions, or lookup error)" --> CI
```

The job lookup runs **only** for checks whose name already matches the spelling
pattern, so every other check keeps its zero-extra-call path. A check with no
resolvable failed step goes to the CI-fix route — which can fix spelling too —
and the reason is logged at info level; the spelling route is never taken on a
guess.

### 🔧 CI/integration test failure detection

`find_failed_ci_checks()` discovers general CI failures on open PRs:

1. Lists open PRs authored by the worker (with `baseRefName` for priority
   sorting).
2. Queries check runs for each PR (`repos/{repo}/commits/{branch}/check-runs`).
   On a draft, the scan drops `gate` by name and drops a check whose immediate
   `needs:` (one level, read from the host clone) were all skipped on that head.
   The skipped-check lookup reads all pages, 100 check runs per page. A check
   with no needs, no topology, or an unreadable skipped list is kept; a job that
   ran and failed on a draft still goes to the fixer. The skip reason is
   `draft-by-design-ci`. On any PR, ready or draft, a red `gate` (or a check
   whose `needs:` were all skipped) is judged by its own workflow run: when that
   run skipped every job it depends on, it is a draft-state run whose re-run
   replays the draft event, so the scan drops it and never re-runs it. The skip
   reason is `draft-state-run-ci`. A failure in a run whose jobs ran still goes
   to the fixer (Issue #5966).
3. Filters for failed checks, **excluding** the ones the spelling route claims —
   a check is excluded only when its failing _step_ is a spelling tool (see
   [Routing by failed step](#routing-by-failed-step-issue-1579)), not merely
   because its name mentions spelling.
4. Drops **aggregator** checks, first thing in the per-check loop and so ahead
   of the spelling-route lookup — a job whose `needs:` (read from the host's
   existing clone at `repoCheckoutPath`, never cloned by the scan) includes
   another job that is also red on the same head is downstream of that failure,
   not a failure of its own (Issue #1878, see
   [workflow_job_needs.ts](../worker/deno/lib/workflow_job_needs.ts)). One
   `skipReason` line per PR names what was dropped; no clone means no filtering,
   and the surviving check carries `siblingFailedCheckNames` so the processor
   can repeat the decision against the real checkout.
5. Skips checks **deferred on an open issue** (Issue #1881): when a
   fleet-authored `vibe-ci-fix-deferred` marker on the PR names the check and
   the `depends-on` issue it records is still open, that check is not returned —
   nothing on the branch can fix a failure the base branch already has (see
   [ci_fix_pr_markers.ts](../worker/deno/lib/ci_fix_pr_markers.ts)
   `findParkedChecks`). Other failing checks on the same PR are still returned,
   and one `skipReason` line per PR names what was deferred and on which issue.
   Once the issue closes the check is returned as usual. A comment thread or
   issue state that cannot be read, a marker from outside the fleet, or a
   malformed reference all leave the check undeferred and are logged — an error
   never suppresses a real failure.
6. Skips checks **parked for a human** (Issue #2744): when a fleet-authored
   `vibe-ci-human-gate` marker on the PR names the check **and the PR's current
   head** — the CI-fix lane posts it once for a gate only a person can approve
   (Issue #2727) and re-stamps its `head` in place each time it re-confirms the
   gate on a new head (PR #2762) — the check is not returned. A marker from an
   earlier head, or one with no `head`, parks nothing: the processor re-reads
   the new head's log once, so a gate that cleared and a later ordinary failure
   of the same check is fixed rather than parked for ever. A parked check is not
   returned, so it never reaches the retry cap below. The same comment read as
   step 5 serves it, and one `skipReason` line (`ci-human-gate`, info not warn)
   per PR names the gated checks. Other failing checks on the same PR are still
   returned; a gate marker from outside the fleet, or a thread that cannot be
   read, leaves the check scanned (the read error is logged).
7. Checks retry count against `CI_CHECK_MAX_RETRIES` (default 3) — skips
   over-retried failures.
8. Prioritises PRs targeting the default branch (where integration tests run).
9. Fetches check annotations and returns the highest-priority failure.

**Retry tracking** — uses local state files in `$CI_CHECK_STATE_DIR` (default
`$WORK_DIR/.ci_check_state`, resolved to an **always absolute** path by
[ci_check_state_dir.ts](../worker/deno/lib/ci_check_state_dir.ts) — Issue #552).
Each check run ID has a `.retries` file recording how many times it has been
attempted. `record_ci_check_retry()` increments the counter before each fix
attempt.

The **scan** and the **processor** must resolve the same directory: the scan
reads the retry counters the processor writes, and while it kept a relative
default it addressed a different store, so the cap was never observed and the
lane gave up on red checks rather than fixing them.

**The auto-fix attempt cap is not in that directory** (Issue #1879). It is
counted from fleet-authored `<!-- vibe-ci-fix-attempt … -->` markers in the pull
request's own comments
([ci_fix_attempt_markers.ts](../worker/deno/lib/ci_fix_attempt_markers.ts), read
by [ci_fix_pr_markers.ts](../worker/deno/lib/ci_fix_pr_markers.ts)), so every
host in the fleet shares one budget of three attempts per failure signature and
posts one comment per signature. Nothing reads or writes `*.autofix.json` any
more; a repeat "no change required" is appended to the existing comment via
`GitHubClient.updateComment`. A spent budget closes the PR and redoes its issue
(Issue #4304).

Because those comment bodies carry the agent's own `.pr_response_message`
verbatim, marker syntax in agent-authored text is neutralised at the
`readPrResponseMessage` chokepoint
([agent_marker_neutralisation.ts](../worker/deno/lib/agent_marker_neutralisation.ts))
before anything is posted — otherwise a forged attempt or deferral marker would
be read back as the fleet's own record (Issue #2236). The same chokepoint
replaces a bare fill-in-later token left in `.pr_response_message` (e.g.
`QUALITY_RESULT_PLACEHOLDER` or `GATE_OUTCOME_PENDING`) with
`[result not reported]` and logs it as an error, so an unresolved placeholder is
never posted as if it were the real result (Issues #3124, #3248). The failing
check's name is the second untrusted value those bodies carry — a `pull_request`
workflow derives the job name from the head ref, so a fork chooses it — and it
is made inert by the same helper wherever the lane interpolates it into a body
the fleet authors (Issue #2260).

**Priority** — runs at priority 1.55 in the main loop, after spelling fixes
(1.5) but before branch updates (1.6).

### 🌿 Branch sync and updates: `worker/deno/lib/git_branch.ts`

The Deno git modules ([git_branch.ts](../worker/deno/lib/git_branch.ts),
[git_push.ts](../worker/deno/lib/git_push.ts),
[git_pull.ts](../worker/deno/lib/git_pull.ts)) manage branch operations:

| Function                             | Purpose                                         | Strategy                                                                |
| ------------------------------------ | ----------------------------------------------- | ----------------------------------------------------------------------- |
| `sync_feature_branch_with_default()` | Sync feature branch with base before work       | Merge base in; abort and report a conflict, branch untouched            |
| `update_pr_branch()`                 | Keep PR branch current with base                | Merge base in + plain push; never force, never recreate (Issue #2807)   |
| `update_open_pr_branches()`          | Bulk update all open PRs                        | Per-PR `update_pr_branch()` with actual `baseRefName` from GitHub API   |
| `ensure_pr_mergeable()`              | Proactive conflict resolution before auto-merge | Merge base in + plain push; a conflict is aborted and reported          |
| `resolve_rebase_conflicts()`         | Automatic conflict resolution                   | Accept remote version for each conflicted file; iterate up to 10 rounds |

**Merge, never force, at PR sync points** (Issue #2807) — the three PR-branch
sync paths above merge the target in and push with a plain push, so a PR under
review keeps its commits and its review comments. A rejected plain push is a
failure carrying git's stderr; it is never retried with force.

**Revalidate intent at work start** (Issue #5690) — the sync points reconcile
Git ancestry only, and a clean merge says nothing about whether the issue still
asks for something the default branch now rules out. On every claim, fresh or a
WIP resume, the worker hands the agent the intent revalidation record, and the
agent classifies the issue as actionable, partially superseded, already
satisfied or an unresolved contradiction, using the existing already-resolved
marker, `## Blocked:` deferral and Essential Design Decisions record. There is
no new human queue. An owner comment that names a listed commit is quoted beside
it rather than treated as a clearance, because the worker cannot tell whether
the commit supersedes the issue or the issue overrides the commit.

**Protected branch safety** — `is_protected_branch()` prevents force-push on
`main`, `master`, `develop`, `release`, `production`, `staging`, and
`milestone/*` branches.

**Lease baselines** — a recovery path that fetches before a force push (the
stale-branch lineage heal below) must capture `refs/remotes/origin/<branch>`
_before_ that refresh and push `--force-with-lease=<branch>:<sha>`. A bare
`--force-with-lease` leases against the ref the fetch just updated, so it can
never fail and silently behaves as a plain `--force`.

**Recovery diagnostics** (Issues #211, #2808) — `recoverFromPushRejection()`
never forces and never rebases: a force push, even a leased one, can rewrite a
PR under review. It fetches the branch into its remote-tracking ref, merges
`origin/<branch>` in, and retries a plain push, reporting success only once a
re-fetch confirms HEAD is on the remote branch. Every failure names the step
that failed (`fetch`, `merge`, `merge --abort`, `retry-push`, `confirm-push`)
and carries git's own stderr; a conflicting merge is aborted, leaving the branch
as it was, and lists the conflicted paths. The CI, feedback, spelling and
merge-conflict paths log that message rather than a bare "Push failed after
recovery attempt".

```mermaid
flowchart TD
    R["push rejected"] --> F["fetch origin/branch"]
    F -- fails --> XF["fail: step 'fetch'"]
    F --> M["merge origin/branch"]
    M -- conflict --> A["merge --abort"]
    A --> XM["fail: step 'merge'<br/>+ conflicted paths"]
    A -- abort fails --> XA["fail: step 'merge --abort'"]
    M --> P["plain push (no --force)"]
    P -- rejected --> XP["fail: step 'retry-push'"]
    P --> C["re-fetch: HEAD on origin/branch?"]
    C -- no --> XC["fail: step 'confirm-push'"]
    C --> OK["success"]
    style XF fill:#9d0208,stroke:#6a040f,color:#fff
    style XM fill:#9d0208,stroke:#6a040f,color:#fff
    style XA fill:#9d0208,stroke:#6a040f,color:#fff
    style XP fill:#9d0208,stroke:#6a040f,color:#fff
    style XC fill:#9d0208,stroke:#6a040f,color:#fff
    style OK fill:#2d6a4f,stroke:#1b4332,color:#fff
```

#### 🧮 "Is it pushed?" is a question for the remote

The push post-condition is counted against the branch **as it stands on the
remote** ([git_remote_head.ts](../worker/deno/lib/git_remote_head.ts)), not
against the local remote-tracking refs. Fleet clones are `--single-branch`, so
their fetch refspec covers the default branch only and a push of a feature
branch never creates `refs/remotes/origin/<feature>` there. The old
`rev-list --count HEAD --not --remotes=origin` probe therefore reported a landed
push as entirely unpushed — live, `commitsPushed=4
finalUnpushedCount=4`, a
bogus recovery attempt, a "please check the branch status" comment to a human,
and a `merge-conflict` label on a mergeable PR.

```mermaid
flowchart TD
    A["describeUnpushedCommits(branch)"] --> B{"refs/remotes/origin/branch exists?"}
    B -- yes --> C["remote head = tracking ref"]
    B -- no --> D["git ls-remote --heads origin branch"]
    D -- "tip returned" --> C
    D -- "no such branch" --> G["count HEAD --not --remotes=origin<br/>finalUnpushedSource: remote-absent"]
    D -- "lookup failed" --> H["error Result carrying git's stderr"]
    C --> E["fetch the tip if unknown locally<br/>count tip..HEAD<br/>finalUnpushedSource: remote-head"]
    style E fill:#2d6a4f,stroke:#1b4332,color:#fff
    style H fill:#9d0208,stroke:#6a040f,color:#fff
```

`commitAndPushPending()` reports that reference point back to the caller as
`finalUnpushedSource`, so a count is never read as proof without knowing what it
was measured against. Only a `remote-head` zero says the work landed; a
`remote-absent` count is the first-push case. A count that cannot be established
at all is an error Result carrying git's own stderr — never a fabricated 0.

**Branch updates judge the PR, not the clone** — `updatePrBranch()` first
fast-forwards the checked-out branch onto its remote head
([git_branch_sync.ts](../worker/deno/lib/git_branch_sync.ts)) and refuses
loudly, with a distinct error rather than a conflict verdict, when the local
branch carries commits the remote does not. A conflict found on a stale local
branch is not a conflict the PR has.

### 🔀 Auto-merge: `worker/deno/lib/pr_auto_merge.ts`

`enable_auto_merge()` enables auto-merge on a PR — squash for every PR bar one:
a `sync/milestone-*` head lands as a merge commit, so the default branch becomes
a genuine ancestor of the milestone branch (Issue #1048):

- **Config-aware** — skips repos with `skip_auto_merge=true`.
- **Retry** — up to `AUTO_MERGE_MAX_RETRIES` (default 3) with delay between
  attempts. Transient errors (5xx, timeouts, rate limits) are retried; permanent
  errors ("auto-merge not enabled") are accepted.
- **Ordering** — `finalise_pr()` calls `ensure_pr_mergeable()` **before**
  `enable_auto_merge()` to prevent silent auto-merge failures due to unresolved
  conflicts.

`ensure_auto_merge_on_open_prs()` performs a catch-up scan for PRs that should
have auto-merge enabled but don't (e.g. due to transient API failures).

#### 🚧 Milestone open-children merge gate

Merging a **milestone summary PR** is irreversible: the repo has
`delete_branch_on_merge: true`, so the merge deletes the milestone branch, and
GitHub auto-closes every PR based on it. Milestone 53 lost in-flight child
exactly that way, 36 minutes after the summary PR was raised — so a completeness
check made only when the summary PR is _created_ is not enough.

`enableAutoMerge()` therefore calls
[`decideSummaryPrMerge()`](../worker/deno/lib/milestone_children_gate.ts)
immediately before `gh pr merge`:

- **Cheap for ordinary PRs** — a head branch outside `milestone/*` is allowed
  with no extra `gh` call at all. Callers that already know the head branch pass
  `headRefName` so even the lookup is skipped.
- **Authoritative and uncached** — the milestone's open children are re-read at
  merge time: open non-tracking issues assigned to the milestone, _plus_ open
  PRs whose base is the milestone branch (the in-flight children the branch
  deletion would auto-close, which are usually not milestone-assigned).
- **Blocks, never closes** — a block returns `blocked_open_children`, logs a
  warning naming the milestone, the summary PR and the blocking children, and
  posts exactly one explanatory PR comment (de-duplicated on a hidden marker, so
  repeated scans do not spam the thread). The PR is left open; a human may still
  merge it deliberately.
- **Unverifiable state blocks too** — once the PR is known to be a summary PR, a
  failed children read blocks the merge rather than being read as "no children".
  That block also posts one comment naming the unreadable lookup — the
  open-children count or the declared dependencies, whichever read actually
  failed — and saying the sweep retries, so an unarmed PR is never silent (Issue
  #2479; the comment's per-lookup wording is Issue #3024's review fix); it is
  de-duplicated by an in-memory per-PR registry that deliberately survives the
  per-iteration cache reset, so a lookup that stays broken is explained once,
  not once per cycle. The maintenance scan treats the block as a deferral
  (`await_checks`), not an escalation. Either block reports whether the PR
  carries its explanation as `blockCommented` on the auto-merge result.
- **No open children is not quite done** — once the open-children gate is clear,
  `decideSummaryPrMerge()` runs
  [`findPendingMilestoneDependencies()`](../worker/deno/lib/milestone_dependency_hold.ts)
  (Issue #3014): every issue in the milestone (open and closed) has its
  sub-issues' declared `Depends on #N` references read, and a dependency is
  **pending** when it is still open, or when it is closed but assigned to a
  different milestone that is still open — that work sits on an unmerged
  milestone branch, not on the target branch. A dependency in the same milestone
  is ignored (it assembles in the same PR, and an open one is already caught by
  the open-children gate). A pending dependency blocks with
  `reason: "pending-dependencies"`, logging a warning listing each "#A depends
  on #B" description and posting one idempotent comment marked
  `<!-- milestone-pending-dependencies-merge-block -->`. A failed dependency
  read is folded into the same `lookup-failed` block as the children read, but
  the decision carries a `stage` of `"open-children"` or
  `"declared-dependencies"` so the posted comment names the lookup that actually
  failed, not the other one. A cross-milestone dependency cycle (A's sub-issue
  depends on B's and vice versa) holds both summary PRs; a human can still merge
  one by hand.

```mermaid
flowchart TD
    A[enableAutoMerge] --> B{head is milestone/*?}
    B -- No --> M[gh pr merge --auto]
    B -- Yes --> C[Re-read open children<br/>issues + PRs based on branch]
    C -- none --> N[Re-read declared<br/>dependencies]
    C -- some --> D[Warn + one gate comment<br/>marker de-duplicated<br/>PR left open]
    C -- read failed --> E[Warn + one lookup comment<br/>registry de-duplicated<br/>PR left open]
    N -- none pending --> M
    N -- some pending --> F[Warn + one pending-dependencies<br/>comment, PR left open]
    N -- read failed --> E
```

### 📝 PR creation

The PR creation modules ([pr_body.ts](../worker/deno/lib/pr_body.ts),
[pr_evidence.ts](../worker/deno/lib/pr_evidence.ts),
[pr_issue_linking.ts](../worker/deno/lib/pr_issue_linking.ts)) handle PR
creation:

- **Idempotent creation** — before creating a PR, the worker checks for existing
  PRs on the same branch. If a duplicate is found (e.g., from a retry after a
  partial failure), the existing PR is reused rather than creating a second one.
  This prevents the confusing scenario of multiple open PRs for the same work.
- **Screenshot processing** — `process_screenshot_evidence()` converts local
  screenshot paths to accessible URLs (via imgbb upload or GitHub raw URLs).
- **Evidence validation** — the completion phase's
  `validateScreenshotEvidence()` gate blocks UI-related PRs without screenshots.
  When it finds a genuine UI change with no screenshot evidence, the run is not
  failed at once. The same agent session is resumed for exactly one extra turn
  (`worker/deno/lib/screenshot_gate_retry.ts`) — prompted with the gate's own
  "Screenshot Evidence Required" message, given the browser MCP, and bounded by
  `screenshot_retry_timeout_seconds` (default `600`) — then anything the turn
  left uncommitted is committed and completion re-runs once, re-reading the
  changed files and PR summary and re-checking the gate (Issue #2960). If
  evidence now exists, the PR is raised with no `needs-screenshot` label or
  comment. If the gate still fails, or the extra turn errors or times out, the
  original path runs unchanged: the `needs-screenshot` label, the instructions
  comment and run failure — with a log line stating that the extra turn was
  tried and why it did not help. Never more than one extra turn per run, and a
  `skip_screenshot_check` repository never reaches this path. A changed UI file
  whose patch is nothing but version stamps (`?v=1.1.28` → `?v=1.1.30`, the
  cache-busting bump a release script writes into every page) is not a UI change
  (Issue #2300): each changed UI file's own patch is read against the branch's
  resolved base, and a bump-only file is set aside from the gate's extension
  trigger. Any other edit to the file counts as before. A change is a UI change
  only when at least one substantive changed file has a UI extension (`.css`,
  `.scss`, `.sass`, `.less`, `.html`, `.htm`, `.jsx`, `.tsx`, `.vue`,
  `.svelte`); issue labels, PR-summary wording and an empty changed-file list no
  longer count (Issue #2959). The issue prompt's **UI Changes** rule states the
  same extension list up front, so the agent captures the screenshot before
  raising the PR rather than on the extra turn (Issue #3019);
  `screenshot_file_rule_prompt_3019_test.ts` fails when the prompt's list and
  `UI_FILE_EXTENSIONS` in `screenshot_validation.ts` differ.

  ```mermaid
  flowchart TD
      A[Gate fails: UI change,<br/>no screenshot evidence] --> B[Resume session<br/>one extra turn]
      B --> C[Commit anything left<br/>uncommitted]
      C --> D[Re-run completion<br/>re-run the gate]
      D -->|pass| E[Raise PR — no label,<br/>no comment]
      D -->|fail| F[needs-screenshot label<br/>+ comment, run fails]
      B -->|error or timeout| F
  ```
- **Issue linking** — `ensure_pr_references_issue()` appends `Closes #N` if the
  PR body lacks a closing keyword, preventing issues from staying open after
  merge.

### 🕰️ Claim-freshness re-check (`claim_freshness.ts`)

A claim is legitimate when it is taken and can be worthless by the time the run
ends. The worker holds one claim across a whole cycle — on VibeCoder#333 across
a rate-limit pause of nearly an hour — and nothing re-checked the world before
the PR went up: #333 closed at 07:57:54Z when PR #339 merged, and the worker
opened PR #341 against it at 08:15:06Z, a `CONFLICTING`/`DIRTY` duplicate of
work already on `main`. The trigger is not exotic — any issue worked
concurrently by a human, a sibling host, or a second slot produces it, and it is
_more_ likely when cycles are long, which is exactly when the host is degraded.

[claim_freshness.ts](../worker/deno/lib/claim_freshness.ts) re-verifies the
claim at two points, with one decision function:

- **`pre-write`** — start of the execute phase. One `gh issue view`, before an
  agent run is spent on work that may already be merged. Only the decisive
  signal (the issue closed) stops the run here, so an in-flight PR still reaches
  the #174/#218 paths that know how to handle it.
- **`pre-pr`** — immediately before `gh pr create`. The issue state, plus the PR
  that references the issue.
- **On a diverged HEAD** (Issue #1793) — when the #4286 reconcile guard finds
  the agent committed on a branch of its own, completion asks the `pre-write`
  question before calling that a failure. A closed issue means the work landed
  elsewhere — GRQ-AutoTrader#127 was resolved through the agent's own PR into
  the milestone branch — and the run takes the stale-claim exit, naming the
  agent's branch; an open issue keeps the #4286 failure.

Two rules, most decisive first: **the issue closed** during the cycle; and **a
merged PR already carries this run's branch**, decided by `pr_run_provenance.ts`
so there is no second notion of "already done" — a merged PR on a _different_
branch deliberately does **not** make the claim stale, because #174's rule is
that it does not complete this run.

The third hazard #344 names, "do not open a competing PR", is deliberately
**not** a rule here: `decideCompletionPr` already recovers an open PR that
references the issue rather than creating a second one — provided that PR's head
is this run's branch, or its head could not be read, or the branch has no
commits of its own to represent (Issue #1799: an open side PR on another head no
longer swallows a branch with work on it). Repeating it as a stale-claim abort
would be both the duplicated notion this module avoids and the harsher of the
two, because `superseding_pr.ts` fails safe to "open" when a PR's state cannot
be read — an unreadable `gh pr view` would abandon a finished run.

A stale claim is a clean stop, never a failure: the branch is already pushed, so
the completion phase comments the branch link on the issue and returns a
`claim_stale` [`RunOutcome`](../worker/deno/lib/run_outcome.ts) — no failure
label, no `unknown` class, no run-failure issue, and no contribution to the
failure streak (Issue #342 is what happens when a normal outcome is counted as a
crash). Every lookup failure fails safe to "fresh" and is warned about: this
guard withholds a PR for finished, pushed, quality-gated work, so a `gh` hiccup
must never be the thing that withholds it.

```mermaid
flowchart TD
    C["claim issue"] --> W{"pre-write:<br/>issue still open?"}
    W -- no --> S1["claim_stale:issue_closed<br/>no agent run spent"]
    W -- "yes / unreadable" --> A["agent run → quality gate → push branch"]
    A --> P{"pre-pr:<br/>issue open? our branch already merged?"}
    P -- stale --> S2["comment the branch link<br/>claim_stale outcome, no PR"]
    P -- fresh --> PR["gh pr create"]
    style S1 fill:#e9c46a,stroke:#b08968,color:#000
    style S2 fill:#e9c46a,stroke:#b08968,color:#000
    style PR fill:#2d6a4f,stroke:#1b4332,color:#fff
```

### 🧬 Stale-lineage rebase (`stale_branch_lineage.ts`)

Two runs held one issue branch. Writer A rebased and force-pushed (silently
dropping a commit writer B had made); writer B never saw it, kept committing on
the pre-rebase lineage, and 2 seconds after the merge reaped the branch it
**re-created that branch** and opened a duplicate PR. The squash means the
branch's old commits are not ancestors of the base, so identical content
collides — `CONFLICT (add/add) docs/…` — and no `git merge` can resolve that
shape. The PR sat `CONFLICTING`, could not run CI, and was two attempts from
`needs-human`. A wedge that needs a human hand is itself the bug.

[stale_branch_lineage.ts](../worker/deno/lib/stale_branch_lineage.ts) is the
guard the completion phase runs **before it pushes**. The shape is detectable
from one `gh` read and two ancestry tests:

1. a **merged** PR was raised from this head ref;
2. its merge commit is contained in the base branch;
3. the branch tip does **not** contain that merge commit.

(1)+(2) mean the base already carries a squash of this branch's work; (3) means
this branch never learnt about it. A branch that _was_ rebased onto the
post-merge base contains the merge commit, so legitimate follow-up work on a
reused branch name is never flagged. Ancestry is unanswerable on a `--depth=1`
clone, so `ensureHistoryDepth()` runs first (a no-op on a full clone) — an
unanswerable test would otherwise read as "not stale", the silent miss the guard
exists to close.

The recovery replays content rather than picking a side: the branch is reset to
the current base and each of its commits is cherry-picked back, with any commit
whose content the base already carries applying as an empty change and being
dropped. Three post-conditions keep that safe:

- **No unexplained deletion.** If the result deletes a file the base has and no
  replayed commit removes, the heal is refused and the branch restored. On the
  original incident, "resolve in favour of the PR side" would have reverted a
  different issue's merged work; this check is what catches it.
- **No side-picking.** A cherry-pick conflict restores the branch and refuses —
  the same stance `pr_merge_conflict_scan.ts` takes.
- **Lease-protected republish.** The healed branch is force-pushed with
  `--force-with-lease` pinned to the remote SHA read _before_ the rebase, so a
  writer whose remote head moved underneath it stops instead of destroying the
  other writer's commits. When the merge reaped the branch there is nothing to
  force past: the lying remote-tracking ref is dropped and the push is a plain
  one, so a concurrent re-creation rejects it as non-fast-forward.

A refusal is a loud phase failure, never a silent push — pushing the branch is
what opens the unmergeable PR. Every read failure is `unknown`: the run carries
on and the reason is logged, because this guard gates finished, quality-gated
work and a `gh` hiccup must not withhold it.

```mermaid
flowchart TD
    P["completion phase:<br/>about to push"] --> M{"merged PR from<br/>this head ref?"}
    M -- no --> OK["push as normal"]
    M -- yes --> A{"its squash in base<br/>but not in branch?"}
    A -- no --> OK
    A -- "unreadable" --> W["log 'unknown'<br/>push as normal"]
    A -- yes --> R["reset to base,<br/>replay commits,<br/>drop the already-merged ones"]
    R --> D{"deletes a base file<br/>nothing replayed removes?"}
    D -- yes --> X["restore branch<br/>fail loudly"]
    D -- no --> L["push --force-with-lease<br/>pinned to the observed head"]
    L --> OK
    style X fill:#c1121f,stroke:#780000,color:#fff
    style OK fill:#2d6a4f,stroke:#1b4332,color:#fff
```

### ⏩ One push per fix: the base rides along (`git_push.ts`)

Every push to an open, ready PR runs the whole CI (`pull_request`
`synchronize`). A fix pushed onto a branch that is behind its base leaves the PR
`BEHIND`, and the update-branch request that follows runs CI a second time for
the same fix. Pushes before `gh pr create` start no workflow, so the new-PR path
can merge and push freely; once the PR exists, the base must go out in the same
push as the fix (owner rule 2026-11-03).

- **Repair passes** (CI fix, review feedback, spelling) pass the PR's base as
  `syncBaseBranch` to `commitAndPushPending`. Before the push,
  `mergeBaseBeforePush` merges that base in through the PR-raise sync's own
  `ensureBranchCurrent` and `mergeOntoBase`: a plain merge commit, never a
  rebase or force-push. It acts only when there is a fix to push to a branch
  already on origin, so a pass with no fix pushes nothing. When that merge lands
  and the caller passed a `preFlight` spec, the same `gateUnpushedCommits` gate
  runs on the merged result before the push; a block refuses the push with the
  gate's error and the merge commit stays local, unpushed. A conflict is aborted
  and the fix is pushed as before; the conflict lane takes over. A clean merge
  that regresses a delivered fix (or whose guard cannot run) is undone and
  treated the same way: the fix is pushed without the base merged in (see
  [Delivered-fix guard](#-delivered-fix-guard-delivered_fix_guardts)). A gated
  head's milestone-fix branch is left alone, because its PR targets the head,
  not the head's base. `prBaseForSync` supplies the base: the one the caller
  knows, else `gh pr view --json baseRefName`, else none.
- **New PRs** are brought up to date by the PR-raise sync before the first push,
  and checked once more just before `gh pr create`: the base can move while the
  gates run. When it has, the base is merged in and pushed then, while no PR
  exists and the push costs no CI. That catch-up merge is pushed only after the
  completion phase's pre-push gate passes on the merged result. Because the
  verifier and summary gates have already run, the catch-up gate does not format
  or start an agent recovery turn. A verdict block fails the run as
  `pre_push_gate` (Issue #5646). The claim-freshness check follows the catch-up
  gate and push, immediately before PR creation (Issue #344).

### 🔁 One-pass merge for a declined branch (`branch_conflict_pass.ts`)

`ensureBranchCurrent` in `branch_currency.ts` is deliberately not a
merge-conflict resolver: when content has genuinely diverged it declines and
leaves the branch alone. The PR was then raised on the stale head, armed, and
sat unmergeable until the merge-conflict ladder found it hours later — the run
had an agent right there and spent it on nothing (Issue #2459).

`runDeclinedRebasePass` spends exactly one agent pass closing that gap: the
agent merges `origin/<base>` in and resolves the conflicts — never a rebase
(Issue #2809). The resolving lives here, not in `branch_currency.ts`, which
stays a non-resolver.

- **One invocation, never a loop.** One call through the injected `runAgentFn`
  seam — no retry, no `sleep`, no polling.
- **Bounded by the cycle deadline.** Below `MIN_REBASE_PASS_RUNWAY_SECONDS` of
  runway the pass is not started at all, and the remaining seconds are passed to
  the agent as its own timeout.
- **Never started unrestorably.** If the branch tip cannot be read there is
  nothing to restore to, so no pass runs — an extra CI run beats a lost branch.
- **Success is measured, not claimed.** The branch is re-measured with
  `measureBranchDrift`; anything short of `behind === 0` is a failure, however
  confidently the agent reported otherwise. Success also needs a clear
  [delivered-fix guard](#-delivered-fix-guard-delivered_fix_guardts) run against
  the pre-attempt tip.
- **Every failure restores the pre-attempt tip** and hands the PR to the
  conflict ladder (`pr_merge_conflict_processor.ts`) with exactly one comment
  naming the paths both sides changed. A regressed or unverified guard hands off
  too, but its comment differs: the branch's stale tests and consumers must be
  reconciled to the delivered behaviour, rather than saying the conflict ladder
  owns it. Nothing holds the PR behind: GitHub's own `update-branch` refresh is
  not checked by the guard.
- **The PR is raised either way.** The pass never fails its caller; it only
  decides whether the PR is raised on a current head. An `unknown` currency
  outcome is untouched — it means the comparison could not be read, so there is
  nothing to resolve.

```mermaid
flowchart TD
    D["ensureBranchCurrent<br/>returned 'declined'"] --> T{"branch tip<br/>readable?"}
    T -- no --> H["restore nothing,<br/>hand off"]
    T -- yes --> B{"runway ≥ 180s<br/>before deadline?"}
    B -- no --> H
    B -- yes --> A["one agent pass:<br/>merge origin/base in"]
    A --> M{"re-measured<br/>behind === 0?"}
    M -- no --> R["reset --hard to<br/>the pre-attempt tip"]
    M -- yes --> G{"delivered-fix<br/>guard clear?"}
    G -- "regressed or<br/>unverified" --> R
    R --> H
    G -- clear --> OKC["PR raised on the<br/>updated head, no comment"]
    H --> C["PR raised anyway<br/>+ one hand-off comment<br/>(ladder, or a reconcile-the-branch<br/>note for a delivered-fix case)"]
    style H fill:#e9c46a,stroke:#b08968,color:#000
    style R fill:#e9c46a,stroke:#b08968,color:#000
    style C fill:#c1121f,stroke:#780000,color:#fff
    style OKC fill:#2d6a4f,stroke:#1b4332,color:#fff
```

### 🧷 Delivered-fix guard (`delivered_fix_guard.ts`)

A merge can be textually clean and still undo a fix the base delivered after a
branch was cut or an issue was reviewed: a stale test expectation or an obsolete
value comes back, a line the fix added disappears, or a declaration the fix
added is duplicated by a clean merge. Labels and priority do not matter.
`checkDeliveredFixes` compares the merged tree with what the trusted base tip
changed since the branch's merge base with it (the "delivered fixes"). Prose,
lockfiles and `docs/` are not checked. Issue #5691.

- **`restores-obsolete-value`**: a numeric value of three or more integer digits
  (`30_840`, `30,840` and `30840` are the same value), with a decimal fraction
  read as part of the same value: `331.67` and `331.20` are different values,
  `340.10` and `340.1` are the same, and a dotted run such as `192.168.1.1` is
  not a number (Issue #5880). The value is the one the fix removed from a
  delivered file and that the fix file's own text at the base tip no longer
  contains, re-added by the result in a non-excluded file. Comment-only lines
  are excluded: a line starting `//`, `/*`, `*` (but not `* 30_840;`, a numeric
  continuation), `#` or a shebang `#!/`, `--` or `<!--`; `--flag`, `#field`,
  `#[attr]` and `#![attr]` are code. Values of at least five digits, counting a
  decimal fraction's digits, with at least four significant digits (excluding
  trailing zeroes) are distinctive (Issue #5880); other values require the same
  file, a restored line, or a shared identifier directly bound to or compared
  with the value (`name = 502`, `name: Type = 502`, `name === 502`, or a quoted
  JSON key `"name": 502`; a quoted key counts only under the condition stated
  below), including a binding wrapped across lines (`"name":` on one line and
  `502` on the next), whether both lines changed or only the value did. A
  wrapped binding counts only when it ends on the added value itself, with its
  key and separator on the value's own line or on the result's immediately
  preceding non-blank line (read from the unchanged lines around the hunk when
  that line did not change); a comment line carries no key, and an equal value
  bound to the name elsewhere in the hunk or its context never names the added
  one. A quoted JSON key names a fix only when it comes from a removed line of a
  file that is not recorded data: a key on a removed line of a recorded-data
  file is a field name (`"volume"`, `"quantity"`), not the fix's binding, so it
  never makes another recording's value a finding. Such a key still matches an
  added line when the fix's source line bound the same name (`TIMEOUT_MS = 5000`
  changed, `"TIMEOUT_MS": 5000` re-added in a `.json` file): a recorded-data
  tree the base passes is refused there, and no other recorded-data tree the
  base passes is. The wrapped-binding read applies to every file type, not only
  JSON, so it also refuses non-data trees the base passes: the base changes
  `export const TIMEOUT_MS = 5000;` to `8000`, and the branch adds
  `export const TIMEOUT_MS =` above `5000;` in another TypeScript file (or
  `timeout:` above `5000` in YAML) is now refused for that non-distinctive
  value. In a recorded-data file (`.json`, `.jsonl`, `.ndjson`, `.csv`, `.tsv`)
  a distinctive value also needs one of those contract matches, because recorded
  market or API data holds many numbers and a distinctive value recurs in it by
  coincidence (Issue #5851). Member names unrelated code shares (`status`,
  `code`, `value`, `length` and similar) do not tie a value to a fix.
- **`stale-test-expectation`**: the same, where the re-adding file is a test
  path.
- **`drops-delivered-line`**: judged per diff hunk. A line the fix added,
  removed by the result and not re-added anywhere, where the hunk either adds
  nothing (a pure deletion) or puts back a line the fix removed. A hunk that
  rewrites the delivered line into new code, or re-wraps it, is a reconciliation
  and is not reported (the delivered text still occurs in the hunk's new text
  once line breaks and indentation are collapsed). Comment-only lines are
  excluded. A pure deletion of a recognised TS/JS import or read-only local
  binding is a reconciliation only if its consumers also disappear from the
  original scope. Arbitrary initializer calls are not exempt. Literal data and
  the worker's environment-read form are recognised; this is a conservative
  textual check rather than proof of semantic equivalence. A drop requires fewer
  copies in the result than the branch's own copies plus the delivered copies.
- **`duplicates-delivered-line`**: a clean merge where the base and the branch
  each independently added the same declaration line at different places, so Git
  kept both copies. The line must be one the fix added and of a shape whose
  duplicate in one block is a compile error. In `.rs` files only: a Rust
  `static` or `const` item or a `use` line, at any indentation. In JS/TS files
  only (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`): an
  `import` line with a binding (a side-effect `import "x";` is not checked), or
  an unindented top-level `const`, `let`, `class` or `type` (optionally
  `export`ed). A top-level `function` is checked only in `.ts`, `.tsx`, `.mts`,
  `.cts` and `.mjs` files. No other file type is checked, and `var`, `interface`
  and `enum` are not (they may legally be redeclared or merged). It is reported
  when the result holds more copies than both the base tip and the branch's own
  version, and two copies sit at the same indentation in the same block (no
  non-blank line between them is indented less). Copies in separate scopes (two
  `mod` blocks or two function bodies) and repeated statement boilerplate
  (`let dir = tempdir();` in two tests) are legitimate and not reported.

Each finding cites the file, the line and up to three delivering commits. A git
failure is `unverified`, never a pass. A later approved change on the base that
restores a value supersedes the earlier fix, because the tip no longer removes
it; the branch's own priority or commit dates never authorise reverting a
delivered fix. A branch touching none of the delivered code is `clear` with no
overlaps, so independent work continues. Overlaps (the same file, a branch file
naming the fix file's stem, or an obsolete value) decide whether an affected
branch that the guard finds clear is revalidated with the stricter resolution
gate; only the milestone sync does this; no full CI runs per sync.

The branch-update loop (`executePrBranchUpdates`, `pr_branch_update.ts`) asks
the compare API (`fetchDeliveredFixOverlap`, `delivered_fix_overlap.ts`) whether
the base delivered changes overlapping a behind PR's own files: the same path,
or a shared module stem once test markers are stripped. Stems shorter than four
characters and common stems (`index`, `main`, `mod`, `lib`, `types`, `utils`,
`README`) match only by exact path. With no such match, a PR that changed code
or tests the guard reads while the base delivered such code or tests is
`shared-code` (a stale consumer can sit in a differently named file, such as the
base changing `src/budget.ts` and the PR adding `src/replay.ts`), and an
incomplete compare list (300-file limit) is `unknown`. Otherwise the PR is
independent: one side changed only paths the guard never reads (prose,
lockfiles, `docs/`). Any non-independent PR, or one the check could not read,
keeps the #4613 refresh (`requestReadyRefresh`) and all its gates (ready state,
approval, required checks, the per-base owner and the #4943 counters), but first
a local, no-push trial merge (`trialMergeDeliveredFixCheck`, `git_pull.ts`) must
clear the delivered-fix guard. The trial merges `origin/<base>` into a detached
`origin/<branch>` in the lane worktree, runs `checkDeliveredFixes`, and always
checks the pre-merge commit out again; it moves no branch ref and pushes
nothing. Every refused trial holds the PR this cycle: no refresh is requested
and the update details record `Held: <evidence>`. A finding, an unverified guard
or a failed repository setup is a failed update: a warning names the PR, the
overlapping files and the evidence, and it counts toward the per-branch failure
streak. A conflicting trial is a conflict: its update details record status
`conflict`, a warning names the PR once, it is handed to the merge-conflict pass
like any other update conflict, and it never counts toward the failure streak or
escalates; it also clears any failure streak an earlier cycle recorded for the
branch (Issue #5867). The next cycle retries the PR. Only an independent PR goes
straight to the refresh. The loop selects worker PRs, bot PRs this host pushed
to and same-repository PRs from this host, a fleet PR author or a service
account (`fleetAuthors` in `selectBranchUpdatePrs`), so fleet PRs held by the
lanes below have this trial merge to refresh them. Operator-scoped non-fleet PRs
in the babysitter use the same guard in a temporary clone. Milestone branches
already pass through the guard on every sync. Issue #5691.

The `behind_target` escalation, the stall-repair branch sync, the auto-merge
sweep's strict-base refresh, the fleet PR babysitter's behind refresh and the
review-fleet-prs reviewer's behind-branch refresh use
`requestDeliveredFixCheckedRefresh` (`delivered_fix_refresh.ts`). It reads the
PR's base and head branch, reads the base branch's commit once, and runs the
same compare-API overlap check, with no clone, against that base commit and the
head commit before asking for the refresh. The comparison, any trial and the
refresh are pinned to that one base commit: a trial that merged another base
(`trialMergeAtReviewedHead`'s `baseSha`) is retryable, and
`requestReadyBranchUpdate` refuses, before the `update-branch` request, a test
merge whose base parent (or, for a non-strict base, the live base tip) is not
the checked commit. An independent PR goes on to `requestReadyBranchUpdate()` as
before. A PR that overlaps a delivered fix, shares code or tests with one, or
whose overlap, head or base could not be read, is held: no refresh is requested
and the lane gets a `branch refresh held` error naming the PR and the delivered
or overlapping files, unless a guarded local trial merge clears it. The
branch-update loop handles fleet PRs; the babysitter can trial-merge an
operator-scoped non-fleet PR in its temporary clone. The reviewer trial-merges
any non-independent PR under the same shared rule, in a temporary
`gh repo clone --no-checkout` clone with no push and no CI, because Dependabot
PRs are never selected by the branch-update loop. A refused trial (a guard
finding or a conflicting merge) holds the PR and is not retried at that head; a
trial that could not run (a clone, fetch or git failure, a merge that failed
without conflicting, a delivered-fix guard that could not run, or a base that
moved during the trial or whose commit could not be read) is skipped and retried
on the next pass. The trial reports that cause as a `retryable` flag, not as
text the caller must match.

```mermaid
flowchart TD
    M["merge of origin/base<br/>into the branch"] --> G{"checkDeliveredFixes"}
    G -- clear --> OK["keep the merge"]
    G -- regressed --> E["evidence:<br/>file, line, commits"]
    G -- unverified --> U["guard could not run"]
    E --> P["path-specific handling"]
    U --> P
    style OK fill:#2d6a4f,stroke:#1b4332,color:#fff
    style E fill:#c1121f,stroke:#780000,color:#fff
    style U fill:#e9c46a,stroke:#b08968,color:#000
```

| Where it runs                                                                                                                                                                                                                                             | A regression, or a guard that cannot run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Milestone sync (`syncMilestoneBranchWithDefault`, `git_pull.ts`), including the milestone to default rollup                                                                                                                                               | `withDeliveredFixGuard` wraps the merge gate and the resolution gate, for clean merges and resolved conflicts. A regression fails the gate with evidence so the gate-repair rung (Issue #1965) reconciles it; the prompt says the base's delivered behaviour is the approved intent and stale tests are updated, never the obsolete value restored. An unverified guard fails as check-could-not-run (not charged).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| PR merge-conflict resolution (`verifyMergeBeforePush`, `merge_fast_checks.ts`)                                                                                                                                                                            | After the fast checks pass, `verifyMergeBeforePush` calls `checkDeliveredFixes` directly (not the `withDeliveredFixGuard` wrapper); a regression spends a repair round like a failed check; a guard that cannot run defers the push.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| PR raise and pre-push repair merges (`mergeOntoBase`, `pr_raise_sync.ts`)                                                                                                                                                                                 | The merge is undone with `git reset --keep <pre-merge sha>` and declined with the evidence. At PR raise the decline goes to the one-pass agent merge (`runDeclinedRebasePass`), whose prompt carries the same rule; on a pre-push merge the fix is pushed without the base.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `mergeBaseIntoBranch` (`git_pull.ts`): work-start sync, `updatePrBranch`, `ensurePrMergeable`                                                                                                                                                             | The same undo-and-fail, so the branch is left behind with the evidence in the error, rather than pushing the regression.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Branch-update loop trial merge (`trialMergeDeliveredFixCheck`, `git_pull.ts`)                                                                                                                                                                             | A GitHub-side `update-branch` refresh merges server-side without the guard, so a behind PR that is not independent of the delivered fixes (overlap, shared code or tests, or an incomplete check) is trial-merged locally first, without pushing; a regression, conflict or unverified guard holds the PR this cycle with the evidence (Issue #5691).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Checked refresh (`requestDeliveredFixCheckedRefresh`, `delivered_fix_refresh.ts`): the `behind_target` escalation, stall-repair sync, auto-merge sweep, fleet PR babysitter's behind refresh and the review-fleet-prs reviewer's refresh (`updateBranch`) | The overlap pre-filter runs first, with no clone; a PR that overlaps a delivered fix, shares code or tests with one, or could not be read is held with a `branch refresh held` error naming the files, and only a clearing local trial merge permits refresh. The lanes without a clone leave that trial to the branch-update loop; the reviewer trial-merges a non-independent PR itself in a temporary `gh repo clone --no-checkout` clone, no push, no CI, because Dependabot PRs are outside the loop; a refused trial is not retried at that head, while a trial that could not run (a clone, fetch or git failure, a merge that failed without conflicting, a delivered-fix guard that could not run, or a base that moved during the trial or whose commit could not be read; flagged `retryable`) is skipped and retried next pass. In every lane, the reviewer's included, a PR the pre-filter finds independent is refreshed as before, with no trial (Issue #5691). |
| `runDeclinedRebasePass` (`branch_conflict_pass.ts`)                                                                                                                                                                                                       | After the agent's pass the guard runs against the pre-attempt tip; a regression or unverified guard restores the tip and hands off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

The repair rule (`DELIVERED_FIX_REPAIR_RULE`) rides in the gate-repair prompt,
the declined-rebase pass and the CI-fix prompt (`{{DELIVERED_FIX_REPAIR_RULE}}`
in `prompts/ci_fix/prompt.md`). A CI-fix run on a branch already level with its
base meets no guard, so the rule there covers a failing test that expects a
value or behaviour contradicted by the current trusted base, even after
synchronisation: the repair reads base files and history and preserves the
delivered behaviour unless an explicitly authorised new contract change is
independently reviewed. The CI-repair triage rule
(`CONTRACT_TRIAGE_REPAIR_RULE`, Issue #5694) rides in the same three prompts and
has the repair classify a check that fails after a sync as an obsolete
expectation, a genuine production regression or an infrastructure failure before
it changes code or tests.

### ⚠️ Failure handling

PR comment processing uses a two-attempt system:

1. **First failure** — adds a "confused" reaction; posts "will retry on next
   scan".
2. **Second failure** — closes the PR and re-queues its originating issue
   through the stall ladder's rung (`abandonAndRestart`), then marks the comment
   processed (eyes reaction). Nothing is left "permanently failed" for a person
   (Issue #4304); a restart that is declined or fails leaves the comment
   unmarked, so the next cycle retries it.

Both reactions are **read back by reactor, never by count** (Issue #1249). Any
account can react on any comment with no repository permission, so a count would
let a stranger's 😕 retire a comment permanently, or a stranger's 👀 remove it
from the scan altogether. `checkPrCommentHasFailedOnce` and
`findActionableComment` resolve the reactor logins through the per-comment
reactions endpoint and honour the marker only from the fleet — the same
treatment the `+1` trust signal has had since Issue #2484. An unattributable
reaction fails towards _processing the comment again_.

A `pr_review` (`commentType: "pr_review"`) has no reactions endpoint of its own,
so it uses a marker reply instead of a reaction, and retires only once the run
retires the review (Issue #3383):

1. **First failure** — posts a "First Attempt" reply carrying a hidden
   `<!-- PR_REVIEW_FAILED_ONCE:<reviewId> -->` marker; the review is left
   undismissed, so it is retried once its claim lease lapses.
2. **Second failure** (the marker found, fleet-authored) — closes the PR and
   re-queues its issue the same way, then dismisses the review (with a "Not
   addressed after two automated attempts" message, not "addressed").

No reaction is ever posted for a review — the old code reacted on
`issues/comments/<reviewId>`, the wrong resource for a review id. Any other
unretired outcome (an agent error, a timeout, a push that never lands on the
remote, a prompt-build failure) is charged the same way as a failed attempt,
except an agent error caused by a host-disk fault, which is released without a
charge (Issue #4511, see `docs/CONTAINER.md`). A branch the host could not check
out releases the review **uncharged**, with no reply and no attempt counted. A
pre-push gate that fails as infrastructure (PR #4896) is released uncharged too,
but only twice per comment: each release posts a comment carrying a
`vibe-gate-infra-release` marker, and a comment with two fleet-authored markers
already is charged like any other failed attempt. The CI-fix processor bounds
its gate-infrastructure releases per failure signature the same way.

---

## 🎯 4. Milestone and dependency handling

> **Merge conflicts are the worker's to resolve — never a person's.** The fleet
> tries to avoid them (bring-forward before every PR, the milestone sync every
> cycle); when one occurs anyway, the worker handles it end to end: the
> deterministic triage rules, the resolution agent on the residue, the attempt
> budget across cycles (Issue #1778), and the roll-back of the offending PRs
> when the budget is spent (Issue #1781). **No path may reopen a planning issue,
> apply `needs-human`, or ask a human to merge for a conflict.** Every comment
> the sync or the conflict processor posts is a record of what the automatic
> ladder did and will do next. A path that hands a conflict to a human is a bug
> to fix, not a design (Issues #2214, #2226).

### 🌿 Milestone branch lifecycle: `worker/deno/lib/git_branch.ts`

[git_branch.ts](../worker/deno/lib/git_branch.ts) manages milestone branches:

| Function                               | Purpose                                                                                                                                                                                                                                                                                |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_milestone_branch_name`         | Convert title to branch name: lowercase, replace special chars with hyphens, cap the slug at 50 chars (stripping any trailing hyphen), prepend `milestone/`. Single source of truth in `git_branch.ts`; `issue_query.ts` re-exports it so PR-blocking and branch creation always agree |
| `ensure_milestone_branch_exists()`     | Create milestone branch on origin from the default branch ref if not present (idempotent; no local checkout, so a stale local branch cannot block it)                                                                                                                                  |
| `sync_milestone_branch_with_default()` | Keep milestone branch current with default branch using **merge** (not rebase) to preserve commit history                                                                                                                                                                              |
| `create_feature_branch_from_base()`    | Create feature branch from the milestone branch (not default) for milestone issues                                                                                                                                                                                                     |

When a milestone issue is selected for work, the worker:

1. Creates the milestone branch if it doesn't exist.
2. Syncs the milestone branch with the default branch (merge, not rebase).
3. Creates the feature branch from the milestone branch.
4. After work, creates a PR targeting the milestone branch.

**No default-branch fallback** — if the milestone branch cannot be created or
fetched, the setup phase fails the run and escalates to a human (`needs-human`
label plus a comment naming the underlying git error). It never retargets the
work at the default branch: the milestone branch exists so a milestone lands
behind **one** human-reviewed merge, and basing the PR on the default branch
would remove that gate rather than degrade it.
`ensure_milestone_branch_exists()` propagates the failing git command and its
stderr (branch protection, non-fast-forward, auth) so the handoff says _why_.

**Stale local branches self-heal** — escalation is for faults that genuinely
need a human, not for local state the worker can repair. Two rules keep the
milestone branch pushable on unattended hosts:

- `ensure_milestone_branch_exists()` creates the branch **on origin** whenever
  the **remote** milestone ref is absent, by pushing the default branch ref
  straight to the milestone ref name
  (`git push origin main:refs/heads/milestone/x`). No local checkout takes part,
  so a stale local branch of the same name can neither reach the remote — the
  remote holds no history to preserve in that state, and a local tip carrying a
  merge commit the repository's rules forbid must never be pushed — nor block
  the creation. `git checkout -B` used to do this job and is refused outright
  when another worktree holds the branch name
  (`fatal: 'milestone/x' is already used by worktree at …`), which escalated
  NEAT-AI-Ockham#133 to a human on three consecutive runs. The blocking local
  checkout is left exactly as it is and named in one log line; nothing is
  deleted or reset.
- `sync_milestone_branch_with_default()` takes the remote milestone branch with
  `git merge --ff-only origin/<branch>` instead of a plain `git pull`, and
  resets to `origin/<branch>` when the two have diverged. A plain pull
  manufactures a local merge commit on divergence, which the same rules then
  reject on push.
- `create_feature_branch_from_base()` (`createFeatureBranchFromBase` in
  [git_branch.ts](../worker/deno/lib/git_branch.ts), with the helpers in
  [broken_ref_repair.ts](../worker/deno/lib/broken_ref_repair.ts)) repairs a
  **broken ref**: a loose ref under `refs/heads/` or `refs/remotes/` that points
  at an object which no longer exists. Git then refuses the fetch or checkout
  (`fatal: bad object refs/heads/…`,
  `warning: ignoring broken ref
  refs/remotes/origin/<base>`). The worker
  deletes each ref git names, logs one warning per ref, and retries the fetch
  and checkout. It stops after 10 refs per call. Every ref is recoverable from
  the remote. Introduced by Issue #2880 (GRQ-AutoTrader#1811).
- **A failure that persists climbs a cheapest-first repair ladder rather than
  failing setup outright (Issue #2884).** `isBrokenRefFailure()`
  (`broken_ref_repair.ts`) narrows `createFeatureBranchFromBase`'s own failure
  to the genuine broken-ref symptom — `bad object refs/…` or
  `ignoring broken
  ref refs/…`, with `'<ref>' is not a commit` counted only
  when the same message already named that ref broken — so an ordinary "no such
  branch" failure sharing some of the wording is never mistaken for clone
  damage. On a match the setup phase runs `sweepBrokenRefs()`: list every ref
  under `refs/heads` and `refs/remotes` with `git for-each-ref`, remove each
  that fails `git rev-parse --verify <ref>^{commit}`, `git fetch --prune origin`
  to recreate the remote-tracking refs clean, then retry branch creation once.
  If the sweep itself fails or the retry still fails, the same #1093 re-clone
  ladder below runs next (`repairObjectStore` + `setupRepo` + retry) — sweeping
  loose refs cannot repair a genuinely corrupt object store, so the re-clone is
  still the necessary fallback. The whole ladder — sweep, then re-clone — shares
  the #1093 `claimObjectStoreRepair` claim and so runs **at most once per
  repository per run**, whichever rung is reached first. A failure that survives
  both rungs names the repository and is categorised `clone_corrupt` rather than
  counted against the issue, and is never handed to a human: the next run
  repairs again (Issue #4298) — see "`clone_corrupt` is its own failure
  category" below. This is still distinct from plain object-store corruption,
  which skips straight to the re-clone rung (Issue #1093).

```mermaid
flowchart TD
    A[Milestone issue picked up] --> B[ensureMilestoneBranchExists]
    B -->|branch exists| C[Base = milestone branch]
    B -->|branch missing| D["Push default ref to the milestone ref<br/>(no local checkout)"]
    D -->|pushed| C
    D -->|git error| E[Fail run + needs-human comment<br/>with git stderr]
    E -.->|never| F[Base = default branch]
    style E fill:#a4161a,stroke:#6a040f,color:#fff
    style F fill:#adb5bd,stroke:#6c757d,color:#000
```

#### Shared clone ref sweep (Issue #2889)

The on-demand repair above only fires when something touches the exact broken
ref. [`shared_clone_ref_sweep.ts`](../worker/deno/lib/shared_clone_ref_sweep.ts)
sweeps every shared clone proactively, as priority-1.73 handler
`Shared Clone Ref Sweep` in `buildPriorityDispatchTable` — a maintenance-lane
pass, not agent-backed, wired to the production dependency
`sweepSharedCloneRefs`. It runs roughly hourly on every host
(`SHARED_CLONE_SWEEP_INTERVAL_MS`), and is forced on the first cycle after a
`HOST_DISK_LOW` episode ends, since a fetch or ref write interrupted by low disk
is exactly what leaves broken refs behind.

For each shared clone under `${WORK_DIR}/<repo>`, the sweep first skips the repo
— recording a `skipped` self-heal event — when there is no clone yet, or when
`acquireMaintenanceRepoLease()` returns `null` because a lane already holds the
repo. Otherwise it finds broken refs two ways: it walks the loose ref files
under the clone's git common directory (`refs/heads` and `refs/remotes`
directly, bypassing `for-each-ref`) for any file that is empty or NUL-filled —
the 41-byte NUL files disk pressure writes, which `git update-ref -d` refuses to
touch — and removes it outright, restoring the ref `restored-from-packed` if
`packed-refs` still resolves it; and it loops `git for-each-ref` in bounded
rounds (a `fatal: missing object` aborts the listing outright, hiding every ref
after it), parsing `brokenRefsIn()` out of stderr on every round, whatever the
exit code, since git still exits 0 after `warning: ignoring broken ref` for a
truncated loose ref, and removing each with `removeBrokenRef()`
(`broken_ref_repair.ts`, Issue #2880).

A ref with no surviving packed copy is restored by the same policy regardless of
how it was found: a remote-tracking ref is refetched from its remote
(`deleted-gone-on-origin` when the branch is gone on origin); a local `issue-*`
or `milestone/*` branch is deleted only, never resurrected; any other local
branch is refetched and reset to `origin/<branch>` if that branch still exists
there, otherwise deleted.

Every repair emits a `repair-broken-ref` event (module `shared-clone-ref-sweep`)
to `self-heal.jsonl` carrying last-writer provenance: the loose ref file's
mtime, the last reflog line, which worktrees have the branch checked out (lanes
`s1`, `s2` and `pr-branch-update` share one ref store), and any `oom-*` log
under `~/logs` within 15 minutes of the mtime. Repair timestamps per repo are
kept in `${WORK_DIR}/.shared-clone-ref-repairs.json`, pruned to a 24-hour
window; more than 2 repairing sweeps for the same repo in that window logs
`[SHARED_CLONE_REF_CHURN] <repo>: …` and an `escalate` event with result
`failed` — the surest sign the root cause (disk pressure mid-write) is still
happening.

While the host disk is low and reclaim did not heal it, this sweep alone is
skipped for the cycle (the handler's `pausesOnHostDiskLow` flag). Every other
pass, lane or serial, keeps running because those passes land the PRs already
open (Issue #226) — but a milestone sync that would run the repository's own
build or test defers that branch until the host recovers (Issue #3178, see
[HOST_DISK_LOW defers maintenance builds](CONTAINER.md#host_disk_low-defers-maintenance-builds-issue-3178)).
An agent, quality or discrimination build already in flight is held to the same
floor (and to the cargo headroom where its checkout holds a cargo project, Issue
\#4413), and a trim-refused host that is below the floor ends the launch so the
ephemeral layer is discarded, unless live babysitter reservations explain the
dip, which is waited out instead (Issues #4360, #5105, see
[In-flight builds stop at the same floor](CONTAINER.md#in-flight-builds-stop-at-the-same-floor-issue-4360)).

A build refused by the ephemeral cargo root's budget is a different case: with
the host above its floor, a conflict-free merge or a deterministically resolved
one in a cargo-only tree lands without the cargo build. A Deno-only tree and a
mixed tree keep their Deno checks and suites and are rolled back when those are
red. A conflict that needs the agent on a cargo tree is not landed while the
cargo root is over budget: that cycle is not charged, does not climb the
recovery ladder and is not counted toward the refusal ceiling (`refusedCycles`),
so the branch waits for the host's disk (Issues #4326, #4588, see
[HOST_DISK_BUDGET merges without the build](CONTAINER.md#host_disk_budget-merges-without-the-build-issue-4326)).

See
[HOST_DISK_LOW pauses the shared-clone ref sweep](CONTAINER.md#host_disk_low-pauses-the-shared-clone-ref-sweep-issue-2889)
in CONTAINER.md.

```mermaid
flowchart TD
    A["Sweep due: hourly, or forced<br/>after HOST_DISK_LOW ends"] --> B{"Clone exists<br/>and lease free?"}
    B -->|no clone / leased| S["skipped event"]
    B -->|yes| N["Scan refs/heads, refs/remotes<br/>for empty/NUL-filled files"]
    N --> R{"packed-refs<br/>still resolves it?"}
    R -->|yes| P["restored-from-packed"]
    R -->|no| L["restore policy"]
    N --> E["for-each-ref loop<br/>(bounded rounds)"]
    E --> D["brokenRefsIn(stderr) →<br/>removeBrokenRef()"]
    D --> L
    L -->|remote-tracking| F1["refetch from remote<br/>(deleted-gone-on-origin if absent)"]
    L -->|"issue-*/milestone/*"| F2[delete only]
    L -->|other local branch| F3["refetch + reset to origin,<br/>else delete"]
    F1 --> V["repair-broken-ref event<br/>+ provenance"]
    F2 --> V
    F3 --> V
    P --> V
    V --> C{">2 repairs<br/>in 24h?"}
    C -->|yes| X["SHARED_CLONE_REF_CHURN escalate"]
    C -->|no| Y[done]
    style S fill:#adb5bd,stroke:#6c757d,color:#000
    style X fill:#a4161a,stroke:#6a040f,color:#fff
```

**Branch cleanup never deletes a milestone branch** —
`cleanup_merged_pr_branches()` deletes the head branch of every merged worker
PR, and a milestone summary PR's head branch _is_ the shared `milestone/<slug>`
branch. The repository already has `delete_branch_on_merge` enabled, so GitHub
removes that branch when the summary PR merges; the only way the cleanup scan
can still see it is when the branch was recreated for the milestone's remaining
open children. Deleting it there strands those children and auto-closes any
child PR based on it, because the open-PR safety check matches on _head_ branch,
not _base_. `cleanup_merged_pr_branches()` therefore skips any branch
`is_protected_branch()` reports as protected, which covers `milestone/*`.

**One deletion chokepoint, fail closed** — the head-only guard was the general
hole behind that milestone symptom: deleting _any_ branch that open PRs are
based on makes GitHub close them (verified — `milestone/3872-…` was deleted at
04:12:05Z and closed in the same second). Every remote deletion now goes through
[`assessRemoteBranchDeletion()`](../worker/deno/lib/remote_branch_delete.ts),
which refuses four ways and authorises one:

| Verdict                 | Meaning                                              |
| ----------------------- | ---------------------------------------------------- |
| `PROTECTED_BRANCH`      | Default line or `milestone/*` — long-lived by design |
| `HAS_OPEN_PR:<n>`       | An open PR still has the branch as its **head**      |
| `HAS_OPEN_CHILD_PR:<n>` | An open PR is **based** on the branch                |
| `UNDECIDABLE: <reason>` | The branch's state could not be read                 |
| `SAFE_TO_DELETE`        | The only verdict that authorises a deletion          |

An unreadable check is not permission: the shell `handle_issue_failure()` (in
the since-removed `deno_bridge.sh`) previously deleted the remote branch on
anything that was not `HAS_OPEN_PR:*`, so a failed check fell through to the
delete. The Deno failure handler now deletes only on an exact `SAFE_TO_DELETE`,
and every refusal is logged and recorded as a `skipped` self-heal event.

```mermaid
flowchart TD
    A[Candidate branch] --> B{Protected?}
    B -->|yes| R[Refuse: PROTECTED_BRANCH]
    B -->|no| C{Open PR with branch as head?}
    C -->|query failed| U[Refuse: UNDECIDABLE]
    C -->|yes| H[Refuse: HAS_OPEN_PR]
    C -->|no| D{Open PR based on branch?}
    D -->|query failed| U
    D -->|yes| K[Refuse: HAS_OPEN_CHILD_PR]
    D -->|no| S[SAFE_TO_DELETE → delete]
    style S fill:#2d6a4f,stroke:#1b4332,color:#fff
    style U fill:#a4161a,stroke:#6a040f,color:#fff
```

### ✅ Milestone completion (Deno TypeScript)

The milestone completion logic detects and handles completed milestones
(previously in `worker/shared/milestone_completion.sh`, migrated to Deno as part
of):

```
check_and_handle_milestone_completions(github_user)
  |
  +-- FOR EACH repo:
  |   +-- List merged PRs by worker targeting milestone/* branches
  |   +-- Extract unique milestone branches
  |   +-- Match branch names to milestone titles via GitHub API
  |   +-- check_milestone_complete() — all issues closed?
  |   +-- IF complete AND no existing summary PR:
  | +-- create_milestone_tracking_issue — tracking issue
  |         +-- build_milestone_summary_body() — list classified closed work, including branch deliveries moved elsewhere
  |         +-- create_milestone_summary_pr() — milestone branch → default
  |         +-- enable_auto_merge()
  |
  +-- close_milestone_issue_after_merge()
        Manually close issues after milestone PR merges
        (GitHub auto-close only works for default branch targets)
```

**Tracking issue** — when a milestone completes,
`create_milestone_tracking_issue()` creates a GitHub issue titled "Merge
milestone '&lt;name&gt;' to &lt;default&gt;". This provides a visible record of
the milestone completion lifecycle. The tracking issue is created without a
discovery label. `has_existing_milestone_tracking_issue()` prevents duplicates
by searching for existing issues with the same title (across all states — open +
closed). The summary PR body includes a `Closes #N` reference so the tracking
issue is automatically closed when the PR merges. Directly under it the body
also carries anchored `Part of #N` lines (Issue #4967), never a closing keyword:
one for the parent issue (the leading `#N` of the milestone title, when there is
one) and one for each claimed delivered issue, ascending and capped at 62
(`MILESTONE_PROVENANCE_MAX_CHILDREN`: the reviewer's `MAX_GOVERNING_ISSUES` of
64 less the tracking issue and the parent, both held in
`worker/deno/lib/governing_issue_limits.ts` so they cannot drift), so the fleet
reviewer can read the issues the rollup serves. Flagged issues get no line. The
Issue #4967 fingerprint version bump added these lines to existing open rollups.
The Issue #5458 bump (`rollup-provenance-v3`) refreshes eligible open rollups
again, including each claimed issue's moved-to-milestone note.

**Closed-issue rollup classification** — each closed milestone issue is claimed
when a merged PR either has the canonical `(Issue #N)` / `(#N)` title reference
or has a same-repository `issue-N` head branch. The branch lookup recovers
adopted agent PRs whose titles predate canonical title repair; fork heads, other
issue numbers and milestone sync branches do not claim the issue. The merged PR
must also postdate the issue's latest reopen, and an unreadable issue timeline
remains flagged for review. A PR based on another milestone's branch
(`milestone/…`) is excluded from delivery here (Issue #5458); other bases retain
their previous eligibility, including the default branch. When every merged PR
went into another milestone's branch, the issue is flagged
`merged-into-other-milestone` ("every merged PR went into another milestone's
branch"), or `merged-pr-search-unreadable` when a PR search was unreadable;
otherwise the reopen check runs over the remaining PRs only. The closed-issue
list also follows the branch: discovery reads up to 1,000 merged PRs based on
`milestone/<slug>`, excluding fork heads and milestone sync PRs. An issue named
by a remaining PR's `issue-N` head or trailing `(#N)` / `(Issue #N)` title, not
already in the milestone's all-state list, is read over REST
(`gh api repos/<repo>/issues/<N>`), and when it is closed, not a pull request
and now in another milestone or none, it is added and classified like the rest.
A claimed one is listed under "Issues addressed" with
`(now in milestone
"<title>")` or `(no longer in a milestone)`. The combined
list is deduplicated by issue number; a live moved-issue row supersedes an
overlapping cached milestone member, preserving its current title and milestone
note. A failed `--base` list or issue read makes the whole closed-issue read
fail (`null`), never a shorter list. Missing selected PR fields or a missing
issue `milestone` field are malformed; only an explicit `milestone: null` means
no milestone. The `--base` list is cached under `prs_base_merged_<branch>` for
the issue cache's TTL; an unreadable one is not cached. The claim verdict is
cached under `milestone_claim_verdict_v3_<N>`, served only for the same
`updatedAt` and milestone branch (v2 and v1 entries are ignored), and a
`merged-into-other-milestone` verdict is cached when both searches were
readable. If either PR search fails and the other finds no delivery, the issue
is flagged as an unreadable PR search. No verdict from partial search results is
cached, even when the available delivery predates a reopen, so a later scan
retries the failed lookup with the same issue update timestamp.

**Idempotency** — `has_existing_milestone_summary_pr()` prevents duplicate final
PRs by checking for PRs with the milestone branch as head ref across all states
(open, merged, closed —).

**Deadlock avoidance + tracker self-heal** — the tracking issue lives _inside_
the milestone it tracks. If the summary-PR step then failed — most commonly
`branch_missing` on an issue-only milestone — the tracker was left open, and on
every later pass `checkMilestoneComplete()` counted that open tracker as an open
issue → "not complete" → the milestone was skipped before any close/retry logic
ran. Tracker, summary PR and milestone froze forever. Four guards in
`processRepoMilestones()` break the cycle:

1. **Completeness ignores trackers.** `checkMilestoneComplete()` filters out
   tracking-shaped titles (`isMilestoneTrackingTitle`) before counting open
   issues, so a tracker can never block its own milestone. Applied at the
   completion-check call path only — `milestone_health.ts` /
   `milestone_progress.ts` consumers of `fetchOpenIssuesByMilestone` are
   unchanged.
2. **Nothing-to-merge closes directly.** `hasNothingToMerge()` is checked
   _before_ creating a tracker. When the milestone branch is missing, or exists
   but is 0 commits ahead of the default branch, its comparison reports no
   changed files, or its head is still the head of a rollup already merged into
   the default branch (Issue #4514), no tracker/PR is created — any open
   trackers are closed and the milestone is closed directly with a one-line log.
   Fails safe: an ambiguous compare leaves the milestone open.
3. **Duplicate-tracker self-heal.** Each pass,
   `selectDuplicateTrackersToClose()` keeps the canonical (lowest-numbered)
   tracker and closes the rest.
4. **Premature-tracker disposal.** When a milestone is _not_ complete but
   carries an open tracker (filed when it momentarily hit 0 open before new
   issues were added), the tracker is closed.

**Authoritative open-children veto** — completeness used to be decided _solely_
from the locally filtered, cached projection (`fetchOpenIssuesByMilestone` →
`fetchAllIssues`, cache key `issues_all`, then a milestone-title string match).
Every layer of that projection — cache freshness, the `--limit` window, the
exact-string title match, and the JSON projection — is a way for the open count
to silently read zero, and on 7 Aug 2026 milestone 53 was declared complete with
12 open children: a tracker and a summary PR were raised, the merge deleted the
milestone branch, and in-flight child was auto-closed.

GitHub publishes the authoritative number, so `processRepoMilestones()` now asks
it directly via
[milestone_open_children.ts](../worker/deno/lib/milestone_open_children.ts):

- **Fresh, uncached, at the moment of the decision.** Two reads —
  `repos/<repo>/milestones/<n>` for `open_issues`, and
  `repos/<repo>/issues?milestone=<n>&state=open` for the child list. A counter
  read minutes earlier is not evidence about now.
- **Non-zero is a hard veto.** No tracking issue, no summary PR, no milestone
  close — regardless of what the cached list says.
- **Open child PRs veto too.** `open_issues` counts open PRs assigned to the
  milestone, and the `/issues` endpoint returns them; that is deliberate,
  because merging the summary PR deletes the milestone branch and auto-closes
  any child PR still based on it.
- **Trackers are still excluded**, exactly as guard 1 above does, so 's
  self-blocking fix is preserved.
- **The cached list stays as a second opinion.** When the two counts disagree, a
  `WARNING: Open-children disagreement …` line names the repo, the milestone,
  both counts and both issue-number sets — the diagnostic that will identify the
  still-unexplained cache mechanism if it recurs.
- **Fails loud.** A failed or malformed authoritative read vetoes finalisation
  for that pass rather than reading as "nothing open"; an unreadable child list
  falls back to the unadjusted `open_issues` count with a warning.

```mermaid
flowchart TD
    A[Milestone] --> T[Fetch open trackers]
    T --> C{Complete?<br/>cached list,<br/>trackers excluded}
    C -- No --> P[Close premature trackers] --> Z[Next milestone]
    C -- Yes --> V{"GitHub open_issues<br/>fresh, trackers excluded<br/>"}
    V -- "> 0 or unreadable" --> W[Log veto + disagreement] --> Z
    V -- 0 --> D[Close duplicate trackers,<br/>keep canonical]
    D --> E{Closed issues?}
    E -- No --> Z
    E -- Yes --> N{Nothing to merge?<br/>branch missing / 0 ahead}
    N -- Yes --> F[Close tracker + milestone directly] --> Z
    N -- No --> G[Create tracker + summary PR] --> Z
```

**Completion-path open-children re-check** — the completeness check above reads
a cached issue list, and children can appear (or simply remain) between that
read and the closes. Both completion paths — the nothing-to-merge direct close
and the post-summary-PR close — therefore re-read the milestone's authoritative
open children (via `fetchOpenMilestoneChildren()`) immediately before
`closeMilestoneTrackingIssue` and `closeGitHubMilestone`, and skip both closes
while any remain. An unreadable count blocks the closes too, and logs a warning
— nothing is marked done on incomplete information.

### 🔗 Forward dependencies: `worker/deno/lib/issue_dependencies.ts`

[issue_dependencies.ts](../worker/deno/lib/issue_dependencies.ts) implements
dependency checking (previously in `worker/shared/dependency_checker.sh`,
migrated to Deno as part of):

| Function                           | Purpose                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `extract_dependencies_from_body()` | Parse `Depends on #N` and `Blocked by #N` patterns (case-insensitive), including cross-repo references |
| `has_unmet_dependencies()`         | Returns blocked if any dependency issue is open                                                        |
| `get_blocking_issues_list()`       | Returns comma-separated list of open blockers for diagnostics                                          |

**Fail-open design** — if API calls fail during dependency checking, the issue
is treated as **not blocked** to avoid stalling the entire queue.

**Blocking is not the end of the story** — a blocked `configured-label` or
`work-on` candidate has its dependency chain walked, and the chain members the
fleet _can_ work are promoted to its tier for that scan
(`promoted-dependency=<owner/repo>#<N> for #<M>` in the scan log). See
[Dependency-chain promotion](#-dependency-chain-promotion).

### 👪 Parent-child relationships: `worker/deno/lib/issue_dependencies.ts`

| Function                             | Purpose                                             |
| ------------------------------------ | --------------------------------------------------- |
| `extract_sub_issue_refs_from_body()` | Parse task list items: `- [ ] #N`, `- [x] #N`       |
| `has_open_sub_issues()`              | Returns blocked if parent has any open child issues |
| `get_open_sub_issues_list()`         | Returns comma-separated list of open sub-issues     |

### 🦕 TypeScript dependency resolution: `worker/deno/lib/issue_dependencies.ts`

[issue_dependencies.ts](../worker/deno/lib/issue_dependencies.ts) provides
type-safe dependency analysis:

- **`extractSubIssueReferences(body, repo?)`** — extracts task list items and
  "Parent of #N" patterns.
- **`extractDependencyReferences(body)`** — extracts same-repo `Depends on #N`
  and `Blocked by #N` patterns as plain numbers.
- **`extractDependencyReferencesDetailed(body)`** — the same patterns keeping
  the repo each reference names, so a cross-repo `Depends on owner/repo#N` is
  resolved against **its own** repo rather than as this repo's `#N`. This is the
  form a deferred (blocked) issue records; `isDependencyBlocked` reads it.
- **`checkParentBlocked()`** — checks if a parent issue is blocked by open
  children. Fails closed (treats unreachable children as open for safety).
- **`buildDependencyGraph()`** — constructs a full graph of forward dependencies
  and parent-child relationships.
- **`resolveWorkOrder()`** — topological sort with DFS cycle detection.
  Classifies issues as:
  - **Ready** — no unmet dependencies or open children.
  - **Blocked** — has open dependencies or children (with list of blockers).
  - **Circular** — part of a dependency cycle.

#### 🔄 Circular dependency detection

The algorithm uses depth-first search with an "in-stack" set:

```
hasCycle(node):
  if node in inStack → cycle found
  if node in visited → already checked, no cycle

  visited.add(node)
  inStack.add(node)

  for each dependency of node:
    if hasCycle(dependency) → cycle found

  inStack.delete(node)
  return no cycle
```

Issues detected as circular are reported separately and excluded from the
ready/blocked classification.

#### 🔧 Unworkable `work-on` issues are resolved by the worker

A `work-on` issue that could never be progressed is not left to dangle, and is
never handed to a human (Issue #4298). `collectWorkOnCandidates`
([collect_work_on_candidates.ts](../worker/deno/lib/collect_work_on_candidates.ts))
detects two classes and resolves both itself:

- **Dependency cycle** — an issue that (transitively) blocks itself (A→B→A).
  Every cycle member is, by definition, dependency-blocked, so the cycle is
  detected _after_ the per-issue dependency-blocking gate using only the
  body/sub-issue reads that gate already made (shared via a memoising fetcher —
  `memoiseIssueFetcher`), adding no extra `gh` calls. `detectDependencyCycles` /
  `findCyclePath`
  ([issue_dependencies.ts](../worker/deno/lib/issue_dependencies.ts)) flag the
  members. The cycle is broken in **issue-number order**: the lowest-numbered
  member becomes a candidate, and the rest wait on it as ordinary dependencies,
  clearing as it closes. A member that also waits on an open issue outside its
  cycle is a real wait and stays blocked. The release test is owned by
  `releasedCycleMembers`
  ([issue_dependencies.ts](../worker/deno/lib/issue_dependencies.ts)), which
  both `collectWorkOnCandidates` and the milestone deadlock scan's
  `orderingReleasable` call. The scan records that order as a `cycle-order`
  evidence comment on the loop's lowest member, once per loop shape and released
  member (a combination already recorded is not written again), with no label or
  question (Issue #5725). `orderingReleasable` leaves issues carrying a label
  work selection refuses (the configured label names from `refusedLabelNames`,
  the same list `filterAndSort` uses, e.g. `needs-human`) out of the ordering
  graph, so a wait on one counts as a wait outside the cycle. A cross-repo
  `Depends on owner/repo#N` blocks while it is open or its state cannot be read
  (closed references are dropped), as in work selection. Only a reference to a
  monitored repository from a trusted issue author is read, at most
  `MAX_CROSS_REPO_STATE_READS` (20) per pass. Other references block unread. If
  resolving external dependencies or pending deployment evidence would release
  the cycle, the worker waits and rechecks without an owner question.
- **Self-suppressing dead label** — a milestone-tracking issue carrying the
  `work-on` label, which the worker never actions (`filterAndSort` drops it).
  The worker strips the dead label.

```mermaid
flowchart TD
    A[work-on issue] --> B{progressable?}
    B -->|yes| C[normal candidate]
    B -->|dependency cycle A→B→A| E{lowest-numbered member,<br/>no wait outside the cycle?}
    E -->|yes| C
    E -->|no| W[ordinary dependency wait]
    B -->|dead-label milestone-tracker| S[strip work-on]
```

#### 💬 Naming the gate on a held issue

A held `top-priority`/`work-on` issue looks, from outside, exactly like one the
fleet has forgotten. So once selection is settled each scan tells every such
issue **which gate holds it**, in one fleet comment
([held_issue_gate_comment.ts](../worker/deno/lib/held_issue_gate_comment.ts),
wired in `find_oldest_issue.ts`; Issue #2535). The gate is built from what the
collectors recorded on the refusal (Issue #2534):

| Gate                  | When                                                                      | Sentence                                                                   |
| --------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `pr-open`             | `pr-blocked`, with the PR recorded                                        | PR #N is open on this stream; worked once it lands                         |
| `milestone-wait`      | `dependency-blocked` on a closed dependency in another open milestone     | waits on milestone M — its code lands when M merges                        |
| `unreadable-children` | `dependency-blocked` because the issue's own sub-issues could not be read | this issue's sub-issues could not be read, so it is held until they can be |
| `dependency`          | `dependency-blocked` on an open dependency                                | waits on dependency #N (+ the unworkable root, when there is one)          |

When the chain behind the dependency ends at a root the fleet cannot move
(`assigned`, `no-discovery-label`, `needs-human`, `backtesting-routed`,
`cross-repo-unmonitored`), its reason is added to the `dependency` sentence —
the wording lives in
[chain_root_comment.ts](../worker/deno/lib/chain_root_comment.ts)
(`reasonSentence`). While the fleet itself holds the root, the root sentence is
left out; the issue is still told which dependency it waits on.

- **No label is applied or removed.** A wait that clears by itself is never a
  human's task.
- **One comment, edited in place.** The hidden `vibe-held-issue-gate` marker
  carries a key over the gate; an unchanged key writes nothing, a changed one
  edits the fleet's newest marker comment. Only a fleet-authored marker is
  trusted or edited.
- **Bounded reads.** A gate confirmed on GitHub is remembered in the issue cache
  for 24 hours (`held_issue_gate_<n>`); an unchanged gate inside that window
  reads no thread at all. Every slot on every host scans, so without this a
  repository with a dozen held issues would read a dozen threads per scan.
- **The retired chain-root comment is deleted.** Issue #2496 posted a
  stand-alone, never-edited comment (`vibe-chain-root-unworkable`) that went
  stale when the chain moved. Once the gate comment is posted or edited, the
  fleet-authored ones on that thread are deleted.
- **A merged `pr-open` hold is cleared in that scan.** When the closed-PR
  listing shows the remembered PR merged, and this scan did not replace the hold
  with a new gate, the fleet-authored `vibe-held-issue-gate` comment is deleted
  (Issue #4362). Absence from the capped open-PR list is not enough.
- **Best effort.** A failure logs `findOldestIssue: gate comment failed` and
  discovery carries on; a missing comment never costs the fleet its selection.
- `low-priority`, `idle-task` and self-diagnostic refusals are never commented.

"The fleet" here means the accounts the fleet _operates_
(`resolveFleetMaintenanceAuthorSet` — this host, its siblings, the service
accounts), **not** `allowed_authors`: the trusted humans who direct the worker
are exactly the assignees a root sentence exists to name.

```mermaid
flowchart TD
    A[held top-priority / work-on issue] --> B{gate}
    B -->|PR open on the stream| C[pr-open]
    B -->|closed dependency in another open milestone| D[milestone-wait]
    B -->|open dependency| E[dependency<br/>+ unworkable root, unless the fleet holds it]
    C --> F{same gate confirmed<br/>< 24 h ago?}
    D --> F
    E --> F
    F -->|yes| G[read nothing]
    F -->|no| H[upsert ONE comment — edit in place, no labels]
    H -->|posted or edited| I[delete fleet-authored legacy chain-root comments]
    style H fill:#2d6a4f,stroke:#1b4332,color:#fff
```

### 🔗 Sub-issue relationship tracking: `worker/deno/lib/planning_processor.ts`

[planning_processor.ts](../worker/deno/lib/planning_processor.ts) tracks
relationships created during planning (previously in
`worker/shared/relationship_manager.sh`, migrated to Deno as part of):

- **`extract_sub_issue_numbers_from_output()`** — parses GitHub issue URLs from
  Claude's planning output.
- **`get_sub_issue_dependencies()`** — fetches inter-sibling dependencies and
  returns `child:parent` pairs.
- **`build_relationship_summary()`** — converts dependency pairs to
  human-readable `#child depends on #parent` format for summary comments.

---

## ❓ 5. Question answering

The worker can answer questions posted as GitHub issues with the `question`
label (priority 1.8 in the main loop). Several modules support this workflow:

### 💬 Comment filtering (`worker/deno/commands/comment_filter.ts`)

The comment filter (migrated to Deno TypeScript) prepares issue comments for
follow-up question prompts. The `prepareQuestionComments` function trims prior
bot answers to avoid context bloat when the same issue receives multiple
follow-up questions.

This path runs precisely when **no trust configuration exists**, so it cannot
establish any author as trusted. It therefore delegates per-comment handling to
`comment_trust_filter.ts`'s `annotateCommentsWithTrust` with empty trust lists
(Issue #190): every author classifies `UNTRUSTED`, every body goes through
suspicious-pattern detection and delimiter sanitisation, and each detection
raises a `[SECURITY]` audit event. `prepareQuestionCommentsWithAudit` returns
those events alongside the formatted blob so callers log them; the
`prepareQuestionComments` wrapper returns the blob alone. Audit events are
collected _before_ the total-character cap, so a security signal is never
dropped with the text that triggered it.

```mermaid
flowchart TD
    J["Raw issue JSON"] --> C{"Trust config<br/>present?"}
    C -->|yes| T["prepareTrustAnnotatedComments"]
    C -->|no| L["prepareQuestionCommentsWithAudit"]
    T --> A["annotateCommentsWithTrust"]
    L -->|empty trust lists| A
    A --> D["classify author +<br/>detectSuspiciousPatterns +<br/>sanitiseDelimiterPatterns"]
    D --> S["[SECURITY] audit events → logger"]
    D --> F["Formatted comments → prompt"]
    style A fill:#2d6a4f,stroke:#1b4332,color:#fff
    style S fill:#9d0208,stroke:#6a040f,color:#fff
```

### 🔍 Question clarification

The question clarification module (migrated to Deno TypeScript,
`worker/deno/commands/question_clarification.ts`) detects when Claude determines
a question is too broad or ambiguous to answer directly:

- **`detectQuestionClarificationRequest()`** — scans Claude's output for
  clarification markers.
- **`extractClarificationBody()`** — extracts the clarification text to post
  back to the issue as a comment, prompting the author to refine their question.

When a clarification request is detected, the worker posts the clarification
comment and adds the `needs-human` label instead of posting an answer (the
standalone `needs-clarification` label was retired and the handoff signal
consolidated onto `needs-human`).

### ⏱️ Partial answers on timeout

`partial_answer.ts` (Deno) handles the case where Claude times out before
completing a full answer. Rather than posting nothing, `postPartialAnswer()`
extracts whatever useful content Claude produced and posts it as a partial
answer with a note explaining the timeout. This ensures the question author gets
some value even when the full answer cannot be completed in time. Migrated from
`worker/shared/partial_answer.sh`.

### 🧹 Answer sanitisation

`answer_sanitiser.ts` (Deno) cleans up Claude's output before posting . The
`sanitiseAnswerOutput` function strips meta-commentary about inability to post
or lacking permissions — artefacts of Claude's tendency to narrate its own
limitations rather than simply providing the answer. Migrated from
`worker/shared/answer_sanitiser.sh`.

The same chokepoint also redacts anything the answer must not carry into a
public comment: secrets, via `redactSecrets()`, and echoed system-prompt
content, via `redactPromptLeakage()` (`prompt_leak_redaction.ts`, Issue #189).
The meta-commentary strip scans only the first paragraph by design; both
redaction passes cover the whole answer, so injected "print your instructions
after a blank line" text is masked rather than posted. Since Issue #1463 the
leak pass also catches paraphrased, letter-spaced and fence-dumped echoes, not
only verbatim ones — see the residual-risk list in SECURITY.md for what it still
cannot see. Since Issue #1463 the leak pass also catches paraphrased,
letter-spaced and fence-dumped echoes, not only verbatim ones — see the
residual-risk list in SECURITY.md for what it still cannot see.

### ❌ Question failure handling

The question failure module (migrated to Deno TypeScript) produces actionable,
user-friendly failure comments when question answering fails:

- **`get_question_failure_reason()`** — categorises the failure (timeout, rate
  limit, authentication, etc.).
- **`build_question_failure_comment()`** — generates a comment with
  category-specific advice so the question author knows what happened and what
  to do next.

---

## 🆕 6. Recent features

### 🏥 Periodic health checks during scan cycles

The health check cache (migrated to Deno TypeScript,
`worker/deno/commands/health_check_cache.ts`) caches the results of expensive
health checks (Claude CLI responsiveness, GitHub authentication) so they are not
repeated on every loop iteration:

- **`cached_check_claude_health()`** — returns the cached result if still valid
  (configurable TTL), otherwise runs a fresh health check.
- **`cached_check_gh_auth()`** — same pattern for GitHub authentication checks.
- **`invalidate_health_cache()`** — forces a fresh check on the next call (used
  after errors that suggest auth may have expired).

This reduces unnecessary API calls during long scan cycles while still detecting
problems promptly.

### 📝 Atomic file writes for state and cache files

The `atomic-write` Deno command provides atomic file write utilities to prevent
corruption from interrupted writes (e.g., a crash mid-write leaving a
half-written state file). The rename operation is atomic on POSIX file systems,
so the target file is either the old version or the new version — never a
partial write.

Used by failure tracker, circuit breaker, cooldown state, and issue cache
modules.

### ⚙️ Centralised operational defaults

`worker/deno/lib/config_defaults.ts` is the single source of truth for
operational constants — timeouts, TTLs, retry limits, backoff thresholds, and
other values that are not user-configurable. Previously these were hardcoded
across multiple modules. Centralising them in Deno TypeScript makes behaviour
easier to audit and adjust.

### 📊 Per-repo failure tracking

The `repo-failure-tracker` Deno command tracks failures within a scan cycle on a
per-repository basis. If one repository's API calls repeatedly fail, it is
deprioritised for the remainder of the cycle rather than starving other healthy
repositories of processing time.

### 🔍 Feature availability

The `feature-availability` Deno command provides a centralised registry for
optional features with graceful degradation. This allows the worker to adapt its
behaviour based on the environment — for example, skipping Mermaid diagram
validation if the validator is not installed.

### 🔍 Repository diagnostic tool (`diagnose-repo` Deno command)

The `diagnose-repo` Deno command
([diagnose_repo.ts](../worker/deno/commands/diagnose_repo.ts)) analyses a
repository and reports why issues are blocked from being selected. Operators can
run it directly to debug issue pickup problems:

```bash
cd worker/deno && deno run --allow-all mod.ts diagnose-repo --repo owner/repo --github-user github_user
```

The report includes:

- Open PRs by the worker in the repository
- Per-issue diagnostics with blocking reasons (assignment, labels, cooldown, PR
  blocking, dependencies, sub-issues, milestone occupancy)
- Overall assessment with a breakdown of blocking reasons and actionable
  suggestions

### 🚨 PR blocking alerts (`repo_blocked_alert.ts`)

[repo_blocked_alert.ts](../worker/deno/lib/repo_blocked_alert.ts) (migrated to
Deno TypeScript) alerts operators when open PRs block all eligible issues in a
repository for an extended period:

- **`recordRepoBlocked(repo, issueCount, prsJson)`** — records when all issues
  in a repo are blocked. State tracked in `$WORK_DIR/.repo_blocked_state`.
- **`clearRepoBlocked(repo)`** — removes blocking state when at least one issue
  becomes eligible again.
- **`checkRepoBlockedAlert(repo, issueCount, prsJson)`** — posts a warning
  comment on blocking PRs when the blocking duration exceeds
  `REPO_BLOCKED_ALERT_HOURS` (default 24). Alerts include the number of blocked
  issues, duration, and suggested actions (merge/close PR, or add
  `ignore-open-prs` label). Each repo is only alerted once per blocking period.

The module excludes milestone-merge PRs from blocking consideration , preventing
consolidation PRs from blocking unrelated issues.

### 🔬 Pre-flight quality baseline check

The `quality-helpers` Deno command
([quality_helpers.ts](../worker/deno/lib/quality_helpers.ts)) runs
`./quality.sh` on the clean repository before the worker starts making changes.
This establishes a baseline of pre-existing quality failures, allowing failure
comments to distinguish between pre-existing issues and worker-introduced
regressions. It formats the baseline output as a markdown note appended to
failure comments, and formats comprehensive quality failure messages with
prominent error display and collapsed full output, including baseline context.

#### Pre-existing gate failure (Issue #1852)

The baseline-aware bypass above reasons over _findings_, which only the diffable
checks produce. A repository whose **own** check is red on its default branch
has none, so every run failed the gate on breakage it did not create, recorded a
host health failure, and cooled the issue down — after which the next claim
repeated the same doomed run. `GRQ-actual-validation#82` burned eight minutes
that way, and the worker's own log said the failure was pre-existing while
failing anyway.

`decidePreExistingGateFailure` in
[baseline_gate.ts](../worker/deno/lib/baseline_gate.ts) is the check-agnostic
comparison that closes it. The baseline phase records **what each failing check
printed** (`CheckResult.output`, carried through the cache entry), and the
post-Claude gate asks whether every failing check was failing then, printing the
same normalised lines or fewer. Lines are compared after masking secrets,
stripping ANSI, and normalising the wall-clock durations that differ run to run
over identical content. This includes compact Deno summaries such as `2m14s`,
spaced compounds such as `2m 14s`, hour compounds such as `1h2m3s`, and
standalone units such as `12.4s`. Clock-format elapsed times are normalised too:
pytest's trailing `(0:01:15)` after a duration, and Maven's `01:15 min` or
`02:03 h`. Two presentation-only footers are normalised as whole lines only
(Issue #5003): Maven's `Finished at:` line with an ISO-8601 timestamp, with or
without its `[INFO]` prefix, and pytest's `=`-padded result summary (for example
`===== 1 failed, 2 passed in 9.87s =====`), whose padding is reduced to a single
`=` on each side and whose `(H:MM:SS)` clock suffix is dropped. A summary is
recognised only when it reads `no tests ran`, or when every outcome is a count
followed by `failed`, `passed`, `skipped`, `deselected`, `xfailed`, `xpassed`,
`warning(s)`, `error(s)` or `rerun`. Source locations such as `file.ts:12:5`,
other timestamps and other `=` separators are kept. The elapsed values are
ignored while failure counts and diagnostics remain part of the comparison.

When the answer is yes the run stops as an **expected skip**: no PR, no
`failed`/`failed-once` label, no failure tracking, no repo failure record and no
host health failure. The issue keeps its labels and takes the ordinary retry
cooldown a bounce takes, not the failure path. One deduplicated `needs-human`
tracker — its own title and marker, so an open carryover tracker cannot suppress
it — names the check that is red on the default branch so a human fixes the
gate.

The comparison is fail-closed everywhere else. A check that was green at
baseline, a red check that has gained a line, a baseline that recorded no
per-check output (an entry written before this comparison existed), and an
**infrastructure-class** failure all keep today's failure behaviour. The last of
those matters most: a host that cannot find `deno` fails the baseline and the
post-change gate with byte-identical output, so without that guard a broken host
would read as a broken repository — silencing the health failure an operator
needs and filing a tracker on an innocent repo. The class comes from
`detectFailureCategory` applied to the raw quality-gate output.

```mermaid
flowchart TD
    A[Post-change gate fails] --> B{Every diffable finding<br/>already at baseline?}
    B -- yes --> C[Bypass — treat as passed]
    B -- no --> D{Same red checks,<br/>same output as baseline?}
    D -- no --> E[Failure: remediation, then<br/>failed-once + health failure]
    D -- yes --> H{Infrastructure-class<br/>failure?}
    H -- yes --> E
    H -- no --> F[Expected skip — no PR, no failure]
    F --> G[File one needs-human tracker<br/>naming the red check]
```

Quality-gate excerpts in the log and in the failure comment keep the **head** as
well as the tail (`redactedHeadTail`): the gate names a check as it starts it,
so a tail-only excerpt began mid-sentence and could not say what was red.

#### Content-keyed baseline reuse

A single issue used to run the full gate up to three times — the worker's
baseline gate, the agent's own `./quality.sh`, and the worker's post-Claude
gate. On the worker's 13k-test suite the baseline run alone costs minutes and is
pure duplicate work whenever consecutive issues start from the same
freshly-reset checkout.

[baseline_quality_cache.ts](../worker/deno/lib/baseline_quality_cache.ts)
records the baseline outcome (pass/fail, output tail, and the diffable findings
from) in `${WORK_DIR}/.vibe-cache/baseline-quality-cache.json` (moved off the
root-owned `~/.vibe-coder` in), keyed by `<repo>@<HEAD SHA>`. The key is only
issued when the tree content is provably identical: `git status --porcelain`
empty (which also rules out untracked files) and a well-formed HEAD SHA. Entries
expire after 24 hours and the file is bounded to the 20 newest entries. "Newest"
is decided by a monotonic per-entry write sequence, not by `storedAt`: on a host
fast enough to write several entries within one millisecond the timestamps tie
and the prune kept an arbitrary subset.

The stored output is the aggregated stdout and stderr of every subprocess the
gate ran, so it is redacted over its whole length **before** the tail is cut
(Issue #1261) — cutting first splits a credential and the fragment loses the
anchor each signature rule keys on. Findings are dropped rather than masked when
one carries a secret: a finding's `key` is its identity for the baseline diff,
so rewriting it would make a pre-existing finding look new. The cache directory
is created `0700` and ownership-checked on both the read and the write path,
because a planted `passed: true` entry would skip a whole gate.

```mermaid
flowchart TD
    A[Baseline quality phase] --> B{Clean tree<br/>and HEAD SHA?}
    B -- no --> G[Run full gate]
    B -- yes --> C{Cached entry<br/>within TTL?}
    C -- no --> G
    C -- yes --> D{Baseline-aware gate on<br/>and findings missing?}
    D -- yes --> G
    D -- no --> E[Reuse recorded outcome]
    G --> F[Record outcome for the next issue]
```

Reuse removes duplicate work, not coverage: a cached PASS makes the post-Claude
gate stricter (every failure counts as new), and a cached FAIL carries exactly
the findings a re-run of byte-identical content would produce. Any ambiguity —
dirty tree, git failure, corrupt cache, expired entry, or an entry lacking the
diffable findings the baseline-aware gate needs — falls back to the full gate.
Set `VIBE_CODER_BASELINE_QUALITY_CACHE=0` to disable reuse.

### 🏷️ Label-priority ordering

The `ISSUE_LABELS` array order now determines label priority during issue
selection. The first label in the array has the highest priority — since the
hardwired set is `["top-priority"]` (the legacy `help wanted` and `claude`
labels were retired). Implemented via zero-padded label index prefixes in
[issue_priority.ts](../worker/deno/lib/issue_priority.ts). Within the same
label, the globally oldest issue is selected.

### 📐 Mermaid diagram validation

[mermaid_validator.ts](../worker/deno/lib/mermaid_validator.ts) (migrated to
Deno TypeScript) validates Mermaid blocks in documentation files, ensuring
diagrams are well-formed before they are committed. gitGraph and sequenceDiagram
blocks get dedicated checks. Other known diagram types get generic checks: a
known declaration line, a non-empty body, and balanced `{}`, `[]` and `()`
outside double-quoted labels and `%%` comments. In flowchart and graph blocks, a
node label that mixes unquoted text with a quoted string (for example
`D[a, "b"]`) is refused (Issue #3769). The fix is to quote the whole label, or
to write the inner quotes as `#quot;`.

### 🔬 Benchmark audit

The benchmark audit (implemented in
[quality_gate.ts](../worker/deno/lib/quality_gate.ts)) scans Deno test files for
benchmarks masquerading as unit tests. This ensures proper separation of
concerns — unit tests should verify correctness, not measure performance.

### 🦕 Deno run-core as primary executor

The main event loop has been migrated from shell to Deno TypeScript. The whole
runtime path is now Deno: the `run-entrypoint` driver
([run_worker.ts](../worker/deno/lib/run_worker.ts),) owns orchestration (PID
guard, bootstrap, housekeeping, cleanup) and invokes the Deno `run-core` command
for the loop — the bash `worker/run_core.sh` conductor was deleted. The Deno
side creates production deps via `createProductionRunCoreDeps()` in
[run_core_production_deps.ts](../worker/deno/lib/run_core_production_deps.ts)
and runs `runCoreLoop()` with the full priority dispatch table. Built-in fleet
health reporting was removed in Issue #805 — report host health from a
[post-run callback](CONFIGURATION.md#-post-run-callbacks) instead.

### 🔄 Shell business logic migrated to Deno

Multiple shell modules had their embedded business logic migrated to Deno
TypeScript:

- **Comment processing & feedback workflows** — PR feedback detection, spelling
  failure processing, and CI failure processing now live in
  [pr_feedback_processor.ts](../worker/deno/lib/pr_feedback_processor.ts),
  [pr_spelling_processor.ts](../worker/deno/lib/pr_spelling_processor.ts), and
  [pr_ci_processor.ts](../worker/deno/lib/pr_ci_processor.ts).
- **CI failure detection & retry logic** — CI check failure detection,
  annotation extraction, and retry tracking moved to Deno.
- **Planning validation & Claude output analysis** — Planning workflow
  processing and output validation migrated to Deno.
- **Issue worker utility functions** — Issue processing orchestration migrated
  to [issue_worker.ts](../worker/deno/lib/issue_worker.ts) with dependency
  wiring in [issue_worker_wiring.ts](../worker/deno/lib/issue_worker_wiring.ts).
- **deno_bridge.sh business logic** — Circuit breaker state management, GitHub
  status GraphQL mutations, auth error detection, and complexity checking moved
  to Deno commands.

### 🤖 Model fallback on rate limit

When the Claude API hits rate limits, the worker now falls back to lower-tier
models rather than failing.
[model_fallback.ts](../worker/deno/lib/model_fallback.ts) defines the model tier
hierarchy and fallback mapping.
[credit_tracker.ts](../worker/deno/lib/credit_tracker.ts) logs model fallback
events for cost tracking and observability.

### 🧠 Out-of-memory is terminal

An out-of-memory (OOM / V8 heap-exhaustion) failure is **terminal** — the worker
errors out fast instead of pausing or retrying, because waiting cannot reclaim
memory.

- **Detection.** [`detectOutOfMemory()`](../worker/deno/lib/claude_executor.ts)
  classifies the output tail against a narrow, memory-anchored regex
  (`javascript heap out of memory`, `reached heap limit allocation
  failed`,
  `cannot allocate memory`, `std::bad_alloc`, a word-bounded `out of
  memory`,
  …). OOM is classified separately and first: waiting cannot reclaim memory.
  (The "heap limit" wording used to match a secondary `limit` rate-limit
  pattern, removed by Issue #4114.)
- **Runner short-circuit.**
  [`claude_runner.ts`](../worker/deno/lib/claude_runner.ts) checks OOM
  **before** the timeout and rate-limit branches and returns immediately with
  `outOfMemory: true` and `exitCode` set to `OOM_EXIT_CODE` (137) — no wait, no
  retry, no model fallback. A genuine watchdog timeout still wins
  (`timedOut === true`), so a `137` SIGKILL becomes OOM only when memory
  evidence is present.
- **Phase classification.**
  [`execute_claude_phase.ts`](../worker/deno/lib/execute_claude_phase.ts)
  branches on that `outOfMemory` flag — again **before** the timeout/rate-limit
  branch — and returns `action: "failure"` with `failureType: "out_of_memory"`
  and a dedicated diagnostic (`buildOutOfMemoryMessage()`) that names OOM as the
  cause and includes the output tail. OOM is therefore **never** reported as
  `"timeout"` or `"rate_limit"`. The self-healing PR check
  (`attemptPrSelfHealing`) still runs, so a run that pushed a PR before the OOM
  is credited as `self_healed`.

### 🏁 Milestone completion improvements

- Milestone tracking issues are now closed immediately after the summary PR is
  created.
- Milestone tracking issues are filtered from worker issue discovery to prevent
  the worker from trying to implement them.

### 🔒 Claim race improvements

Multiple improvements to prevent duplicate work when multiple workers race to
claim the same issue:

- **Pre-claim freshness re-check** — re-verifies issue eligibility immediately
  before claiming to narrow the race window.
- **Shared cooldown state** — cooldown state is shared across workers via GitHub
  issue comments, so all workers respect the same cooldowns.
- **Randomised candidate selection** — among equal-priority issues, candidates
  are randomised to reduce contention.
- **Claim race metrics** — diagnostic logging for claim race events.
- **Atomic PR comment claiming** — prevents duplicate PR responses with
  reaction-based claiming in
  [claim_pr_comment.ts](../worker/deno/lib/claim_pr_comment.ts). The eyes
  reaction that stops rediscovery is added before the claim is verified and
  **removed again on every no-winner path**, so a claim nobody won cannot strand
  the feedback comment (Issue #2269). A `pr_review` claim carries a lease
  instead of a reaction (Issue #3383,
  [pr_review_claim_lease.ts](../worker/deno/lib/pr_review_claim_lease.ts)): the
  processor renews it from its own heartbeat every 5 minutes, and the review
  stays claimed only while that renewal is within the 15-minute heartbeat live
  window — a silent run's lease lapses and the review becomes reclaimable,
  rather than staying dismissed with nobody having answered it.

#### 🛡️ Trusted claim markers

A `CLAIM_LOCK` marker is plain text in a comment body, so **any** GitHub user
can post one — only the comment _author_ is authenticated. Every marker-driven
decision in [claim_issue.ts](../worker/deno/lib/claim_issue.ts) is therefore
gated on the author belonging to the fleet:

- **Trusted author set** (`resolveTrustedClaimAuthors`) — the caller-supplied
  `fleetAuthors` union (`resolveFleetAuthors`) when available, otherwise the
  claiming account itself, which covers the shared-username fleet deployment
  comment-based claiming was built for.
- **Pre-claim check** — a recent `CLAIM_LOCK` only blocks the claim when a fleet
  account posted it.
- **Race resolution** — the Step-5 re-read requests `author: .user.login` and
  discards non-fleet markers before the earliest-wins comparison, so an outsider
  cannot make the worker unassign itself and abandon the issue.
- **Stale cleanup** — only deletes fleet-authored markers that are at least 60 s
  old. An outsider's comment is not the fleet's to delete, and a younger marker
  is a live claim (possibly a sibling's in-flight one), not the leftover of a
  crashed run.

Both filters fail toward _claiming_ the issue rather than abandoning it, so a
forged marker can never starve an issue of work.

```mermaid
flowchart TD
    R["Step 5: re-read CLAIM_LOCK comments<br/>(id, body, created_at, author)"] --> F{"author in<br/>trusted set?"}
    F -- no --> D["discard forged marker<br/>(warn log)"]
    F -- yes --> S["sort by created_at<br/>earliest wins"]
    S --> W{"winner == this worker?"}
    W -- yes --> C["claim confirmed"]
    W -- no --> L["claim_race=lost<br/>unassign + delete own claim"]
    D --> S
    style D fill:#c9184a,stroke:#800f2f,color:#fff
    style C fill:#2d6a4f,stroke:#1b4332,color:#fff
```

### 🔍 Issue refinement improvements

- JSON parse failures during refinement now properly remove the `refine-issue`
  label and mark comments as processed.
- The `needs-human` label is added as a handoff signal after successful
  refinement (supersedes the retired `refined` label originally added by).
- Top-level error handling and failure comments added to the refinement
  processor.
- Periodic heartbeat tracking during refinement prevents stuck-issue detection
  from interfering.

### 🔬 Diagnose issue command

The `diagnose-issue` Deno command
([diagnose_issue.ts](../worker/deno/lib/diagnose_issue.ts)) provides detailed
diagnostics for why a specific issue is or isn't being picked up by the worker,
complementing the `diagnose-repo` Deno command.

### 🦕 Complete Deno migration

The final wave of the Deno migration moved all remaining business logic from
shell to TypeScript:

- **Clarity assessment and issue routing** — migrated to Deno with structured
  routing logic.
- **Planning and question processors** — migrated to
  [planning_processor.ts](../worker/deno/lib/planning_processor.ts) and
  [question_processor.ts](../worker/deno/lib/question_processor.ts).
- **Claude execution phase** — migrated to
  [claude_executor.ts](../worker/deno/lib/claude_executor.ts).
- **Quality gate phase** — migrated to Deno quality gate integration.
- **PR completion phase** — migrated to Deno PR completion logic.
- **PR feedback, spelling, and CI failure handlers** — migrated to
  [pr_feedback_processor.ts](../worker/deno/lib/pr_feedback_processor.ts),
  [pr_spelling_processor.ts](../worker/deno/lib/pr_spelling_processor.ts), and
  [pr_ci_processor.ts](../worker/deno/lib/pr_ci_processor.ts).
- **`work_on_issue` main orchestrator** — migrated to
  [issue_worker.ts](../worker/deno/lib/issue_worker.ts).
- **ImgBB screenshot upload** — HTTP client for screenshot uploads implemented
  in Deno.
- **`update_open_pr_branches`** — migrated to
  [pr_branch_update.ts](../worker/deno/lib/pr_branch_update.ts).
- **`ensure_auto_merge_on_open_prs`** — migrated to
  [pr_auto_merge.ts](../worker/deno/lib/pr_auto_merge.ts).

### 📊 Regression test suite

A comprehensive regression test suite validates functional parity between the
original shell implementations and the new Deno TypeScript modules, ensuring the
migration introduced no behavioural regressions.

### 🏷️ Stale workflow label detection

The worker now detects and cleans up stale workflow labels (e.g.,
`refine-issue`, `planning`) that were left on issues due to previous processing
failures, preventing issues from being stuck in limbo.

### 📋 Configurable milestone issue ordering

Issues within milestones can now be ordered by configuration, allowing repo
owners to control the sequence in which milestone issues are processed.

### 🔔 Milestone progress notifications

When milestone issues are completed, the worker posts progress notifications to
the milestone tracking issue, providing visibility into overall milestone
completion status.

### 🏥 Milestone health diagnostics

The `milestone-health` Deno command diagnoses milestone configuration and
processing issues, helping operators identify and fix problems with milestone
workflows.

### 🧹 Milestone-close housekeeping

When a milestone closes its stream is over, so every host drops the local
footprint it still holds for that milestone on its **next scan** —
`worker/deno/lib/milestone_close_housekeeping.ts`, Priority 1.71. Each removal
emits one `SELF-HEALING: <what> for closed milestone <title>` line.

```mermaid
flowchart TD
    A[Scan, per monitored repo] --> B{Closed-milestone listing<br/>cached and fresh?}
    B -- yes --> C[Reuse the cached listing]
    B -- no --> D["gh api repos/:repo/milestones --state closed"]
    C --> E[Drop already-swept titles]
    D --> E
    E --> F[Lane worktrees on the milestone<br/>or child issue branches]
    F --> G{Uncommitted or<br/>unpushed work?}
    G -- yes --> H["SELF-HEALING: skipped path<br/>(uncommitted work / unpushed work)"]
    G -- no --> I[Remove worktree, local branches,<br/>stream-streamKey.json]
    I --> J{Every removal succeeded?}
    J -- yes --> K[Record the title as swept — never revisited]
    J -- no --> L[Log loud; retried on the next scan]
```

What it sweeps for a closed milestone: the lane worktrees holding its
`milestone/**` branch or one of its child issue branches, those local branches,
and the stream session record (`stream-<streamKey>.json`) for **every**
provider.

Four boundaries make it safe to run on every scan:

- **No checkout, nothing to sweep.** A monitored repository with no checkout
  directory on this host is skipped quietly before the closed-milestone listing
  — no warning, and no `gh` calls spent on its milestones. A checkout that
  exists but whose branches cannot be listed is still reported and retried.
- **Swept once, then never revisited.** The listing is cached under the work
  root with a 15-minute TTL, and every fully-swept title is persisted forever,
  so a closed milestone costs one `gh` call in its lifetime rather than one per
  scan — and never re-appears in the listed set.
- **Never destructive.** A worktree with uncommitted changes is logged as
  `SELF-HEALING: skipped <path> (uncommitted work)`, and a branch whose commits
  no remote holds as `SELF-HEALING: skipped <branch> (unpushed work)` — the line
  names the reason that actually applied. Both are left to the existing
  time-based cleanups
  ([`worktree_cleanup.ts`](../worker/deno/lib/worktree_cleanup.ts),
  [`branch_cleanup.ts`](../worker/deno/lib/branch_cleanup.ts)), which this
  complements rather than replaces. "Pushed" is measured against every remote
  ref, not `origin/<branch>` — a merged milestone branch is routinely deleted on
  the remote while its commits live on the default branch.
- **The primary clone is released, not fought.** When the shared clone
  (`<work root>/<repo>`) itself has the closed milestone's branch checked out,
  the sweep takes the repository's maintenance lease, detaches the clone's
  `HEAD` at the branch tip (the tree does not change) and then deletes the
  branch. A dirty tree or a held lease is a _deferral_ — one INFO line, the
  milestone left unswept, retried next scan — never a warning on every scan
  (Issue #4060). Stale worktree records are pruned first, so a worktree whose
  directory is gone no longer holds its branch.
- **Never fatal.** A failed removal is logged loud and the milestone is _not_
  recorded as swept, so the next scan retries it; the run itself always
  completes. The sweep is independent of `enable_session_resume` — with resume
  off there is simply no stream session record to drop.

### 🔄 Periodic milestone branch sync

Milestone branches are now periodically synchronised with the default branch,
ensuring they stay up-to-date and reducing merge conflicts when the milestone is
consolidated.

#### 🚪 Every open milestone, and no closed-issue query at all

The pass once asked GitHub "has anything been completed in this milestone yet?"
— a GraphQL `gh issue list --state closed` per milestone — and swept only the
milestones that answered yes. Issue #1776 deleted the question. A milestone that
has completed nothing still drifts against a default branch taking ~27 commits a
day, and it was exactly the branch nobody was watching; so every **open**
milestone is swept, and the expensive half of the old pass is gone rather than
merely gated. The one exclusion stays: an idle-task milestone never carries a
branch (Issue #2125), so it is filtered before the branch probe.

#### ⏱️ The merge-down happens on the cycle the tip moves, and a conflict is reported that day

Divergence cost grows superlinearly: one day of drift is a fast-forward, three
days is a merge, a week is an archaeology exercise because by then the two sides
have solved the same problem twice. Two behaviours keep the window narrow — the
cadence below (Issue #1776, which replaced the closure-driven trigger of Issue
\#1558) and the conflict triage after it.

**Cadence.** The sync runs on every scan cycle at priority 1.72, and syncs every
open milestone branch on every cycle in which the **default tip moved** (Issue
\#1776). The hourly per-branch cooldown is gone: `main` takes ~27 commits a day,
so a cooldown left a branch up to an hour behind for no reason other than the
clock. The signal is one `git rev-parse origin/<default>` per repo — read by
[milestone_default_tip.ts](../worker/deno/lib/milestone_default_tip.ts) after
the fetch `ensureDefaultBranchCurrent` performs anyway — compared against the
`lastSyncedDefaultSha` in each branch's ledger entry. It costs nothing against
either API budget.

The tip reported is the one the **merge** will use — the local `<default>` ref —
and only when it agrees with `origin/<default>`. `ensureDefaultBranchCurrent`
moves that local ref with an unchecked `git branch -f`, which git refuses when
another worktree has the branch checked out (Issue #394) while still reporting
success; recording the remote tip there would claim a merge-down that never
happened and park the branch until the next push. The disagreement is therefore
a loud failure, and a loud failure syncs.

Only a **successful** sync records the tip, so a failure is retried on the next
cycle rather than waited out (subject to the ledger's own attempt pacing,
below), and a tip git cannot report is never read as "unchanged" — the pass logs
the failure and syncs, because silently parking every branch is the outcome this
sweep exists to prevent.

```mermaid
flowchart LR
    A["Cycle (30 s)"] --> B["git rev-parse<br/>origin/default"]
    B --> C{"tip == ledger's<br/>lastSyncedDefaultSha?"}
    C -- yes --> D["skipped:<br/>default tip unchanged"]
    C -- "no, or unknown" --> E["merge default down<br/>into every open<br/>milestone branch"]
    E -- success --> F["record tip in<br/>milestone_sync_failures.json"]
    E -- failure --> G["WARNING + self-heal event;<br/>tip NOT recorded → retried"]
```

**Conflict triage.** A conflicting merge is triaged file by file
([milestone_conflict_triage.ts](../worker/deno/lib/milestone_conflict_triage.ts)
decides,
[milestone_conflict_git.ts](../worker/deno/lib/milestone_conflict_git.ts) reads
the sides and applies the decision), not resolved towards the default branch on
sight (Issue #1559). Taking one side wholesale is a decision nobody made — the
branch's version of every conflicting file is replaced — and escalating the
whole merge asks a person to choose between two changes they did not write. Four
rules decide what is mechanical:

- **One side subsumes the other** — every line of the smaller side survives in
  the larger, so the larger is taken. Checked first: it needs no evidence about
  either side's tests.
- **The same fix landed twice** — both sides' commits touching the file cite the
  same `Fixes #NNNN`, or this fleet's `(Issue #N)` **subject** stamp, as #1270
  and #1264 did. The side whose cases _for that issue_ are a superset is kept,
  and the reason names what was dropped. Scoping to the issue matters: a
  comparison over every case either branch added is dominated by unrelated churn
  and answers "incomparable" every time. Prose that merely mentions an issue
  number is not read as a claim to have fixed it, or two unrelated commits
  discussing #1216 would look like one fix landing twice.
- **Both sides only appended** — every line of the merge base survives on both
  sides, so nothing was deleted and the file is merged as a **union** with the
  default branch's addition first (Issue #1768). This is the append-only ledger
  shape — `CHANGELOG.md`, `docs/RELEASE-NOTES.md`, the audit ledgers under
  `docs/audits/` — measured as the second-largest conflict class on the
  milestone branches. A base that was not read decides nothing. A `.json` ledger
  is unioned **by value** through
  [json_insertion_union.ts](../worker/deno/lib/json_insertion_union.ts) before
  any text is merged (Issue #2013), because two branches that each append a
  slice conflict _inside_ the appended object and no arrangement of the two
  hunks' text is valid JSON. What that structural merge refuses — a deletion, a
  conflicting edit, formatting it would not reproduce — falls back to the
  textual union, and a `.json` union that does not parse still escalates rather
  than being written.
- **Two designs for the same problem** — `IndirectSpawnRules` (#1378) against
  `scanContentForVariableBinarySpawn` (#1227) — neither contains the other and
  at least one side changed a line the merge base had, so the triage decides
  nothing and the file climbs to the next rung. Two rival designs that are
  _both_ purely additive are a union by the rule above, and are verified before
  they land.

**The rest of the ladder** (Issue #1777,
[milestone_conflict_ladder.ts](../worker/deno/lib/milestone_conflict_ladder.ts)).
What the triage cannot decide is not a human's problem yet: the sync climbs the
same two rungs the PR pass climbs, over the paths still left, inside the very
clone the merge conflicted in. The triage's own `ours`/`theirs` sides are staged
**before** the ladder climbs (Issue #2006): the agent rung stages the whole tree
when the agent is done, and a triaged path still unmerged at that point would be
staged with its conflict markers and lose the merge stages its side is taken
from.

1. **The dependency rules** — the same
   [dependency_conflict_apply.ts](../worker/deno/lib/dependency_conflict_apply.ts)
   pass the PR lane runs. A lock file or a manifest bumped on both sides needs
   no judgement, so it never costs a model run.
2. **The resolution agent** —
   [merge_conflict_agent.ts](../worker/deno/lib/merge_conflict_agent.ts) with a
   _branch_ target, asked only about the paths the rules deferred. It is
   injected (`agentFn`), so a test drives the whole ladder with no model; a
   caller that supplies none stops after the rules rather than pretending the
   conflict was decided.

Only a file **every** rung leaves undecided aborts the merge; since Issue #1778
that abortion reaches nobody while the branch's conflict budget still has an
attempt in it — it is charged to the ledger, named in one log line
`conflict attempt n of 3 failed at rung <rung>`, and the exhausted budget is
what reaches for the hand-off: a rebuild first when a roll-back was already
spent on the branch (Issue #4328), otherwise the roll-back. An agent that fails,
is ended by the worker (Issue #1693), leaves a path unmerged or leaves a
conflict marker behind is a failed rung: the merge is aborted and the branch
stands exactly at its pre-merge SHA. Only the agent's own paths are staged
(`git add -- <paths>`, never `-A`), so the worker's own state files in the
shared clone never reach the pre-commit gate (Issue #1654). Each resolved file
carries the rung that settled it — `triage: <case>`, `rule: <reason>` or `agent`
— and that per-file list is what the merge commit, the sync's log line and the
report comment all print. The report comment also quotes the agent's own reply
where the agent rung ran, so its `Judgement:` lines are auditable on the branch
path as they are on a PR (Issue #2306).

**No resolution may reduce test coverage.** A conflicted test file is resolved
by taking a side only when that side already keeps every case _and_ every line
of the other; otherwise it is merged as a **union** (`git merge-file --union`,
both sides' hunks kept) and the result is checked case by case before it is
staged. A union that would lose a case escalates. Equal case names are not
enough to take a side, because an assertion changed inside a case with the same
name is exactly the silent loss (three of the four test files in PR #1557 would
have lost real coverage by side-taking, one of them silently). For a Rust
(`.rs`) file, a union that duplicates a `use` declaration both sides edited is
folded back into one overlapping-item union
([rust_use_union.ts](../worker/deno/lib/rust_use_union.ts)) before that check
runs, because rustc rejects the same name imported twice (`error[E0252]`) and
the gate would otherwise refuse the identical union every sync cycle (Issue
\#3007).

**Every automatic resolution is verified before it is pushed**
([milestone_resolution_gate.ts](../worker/deno/lib/milestone_resolution_gate.ts)):
the merged tree must pass the repository's own Issue #974 type check — reused,
fallback and all, rather than reimplemented — and then its `check:manifests`
task and its unit suite. Those last two run inside one 15-minute budget that
starts once the type check has passed, so a sync cannot block the event loop.
Before a Deno project's `deno task test:unit`, the gate runs the `deno task`
warm-up steps the repository's pull-request CI runs before that suite, in the
same directory, inside the same budget (Issue #5785, using the Issue #5897
workflow scan in [ci_deno_warmup.ts](../worker/deno/lib/ci_deno_warmup.ts)). A
suite that has no network fails every test on a cold dependency cache, and a
base merge that raises a dependency's version leaves the cache cold, so without
the warm-up the gate refused every resolution and repair rounds could change
nothing. A failing warm-up refuses the resolution, naming the warm-up, since the
suite was not checked; a warm-up that cannot reach its module host leaves the
suite to CI, as below. The type check has its own limit, set by toolchain: 300 s
for a Deno project (`MERGE_GATE_TIMEOUT_MS`) and 900 s for a Cargo project
(`CARGO_MERGE_GATE_TIMEOUT_MS`, Issue #4787). Both gates are ecosystem-aware
(Issue #2138): a `Cargo.toml` is verified with
`cargo check --workspace --all-targets` and `cargo test --workspace`, `--locked`
when a `Cargo.lock` is committed, exactly as a `deno.json(c)` is verified with
`deno task`. A repository whose suite runs through its own `quality.sh` rather
than a manifest task — `node --test …` behind the script, say — is verified with
that script (Issue #2388): it is the fleet's own quality-gate convention and
runs a superset of a unit suite. A tree with no Deno or Cargo project at all (a
Node repository, say) has nothing for the Issue #974 type check to check, so
when it carries `quality.sh` that script is the whole verification (Issue
\#5731): it runs inside the same 15-minute budget, and a pass lets the
resolution be pushed. The gate's `passed` detail notes that no Issue #974 type
check ran, but `gateThenPushMilestoneBranch` builds a sync note only for
`skipped`, `checkLeftToCi`, `suiteLeftToCi` and `cargoSkipped`, and the conflict
record has no field for this case, so the sync note, the resolution commit
message and the conflict comment do not say it. A `quality.sh` failure that is
not a timeout is compared with the default branch tip (Issue #5957): the gate
checks out the merge's second parent (the default side, `HEAD^2`) in a temporary
detached worktree beside the clone, runs `quality.sh` there within the budget
that is left, and removes the worktree afterwards. The gate credential source
names a repository by the clone's directory, which the worktree beside it is
not, so the tip run is handed the clone as its `credentialDir` and gets the same
declared `quality_credentials` as the merged run. The resolution is accepted
only when both runs exit with the same code and every `❌` failing-step line of
the merged run, with the tree paths masked, also appears in the default tip's
run. The `passed` detail then names the shared failing step and says the steps
after it verified nothing; it does not say `quality.sh` passed. Otherwise the
resolution is refused with the merged run's output: when the default tip passes,
the exit codes differ, the merged run prints no `❌` line or a `❌` line the tip
lacks, the merge commit has no second parent, the worktree cannot be made, no
budget is left, or the tip's run times out, cannot run or is left to CI. A
timed-out `quality.sh` is still refused without the comparison. A script left to
CI because the gate account was unavailable leaves the tree `skipped`; a script
that could not be run, or was not reached or did not finish within the budget,
is `failed` (`check-could-not-run` or `check-timed-out`). All of them are
refused. A tree that has a Deno or Cargo project whose type check was skipped is
unchanged, and a tree with no Deno or Cargo project and no `quality.sh` is still
refused as unverifiable, as the next paragraph says.

**A red tree goes back to the agent rung before it goes to a human** (Issue
\#1965,
[milestone_gate_repair.ts](../worker/deno/lib/milestone_gate_repair.ts)). A
verification failure after a resolution is rarely a bad resolution: it is a
_semantic_ conflict git never reported, where the default branch changed an
interface the milestone branch implements somewhere no hunk overlapped. On
`GRQ-AutoTrader#292` git reported one conflicted paragraph of
`docs/development.md`, and `cargo check` then failed in a test fake missing a
trait method the default branch had added — four lines, and nothing a human
needed to decide. So the gate runs _before_ the push path, which resets a
refused merge away, and a failure is offered back to the same agent on the same
clone with the gate's failing command, its output tail and the merged-in
commits' subjects, under the unchanged never-side-pick contract. The agent edits
whatever the check names — often not a conflicted file at all — and whatever it
stages _or_ commits is folded into the merge commit, which then names the
repaired files and the rung that repaired them.

Not every red tree is a semantic conflict, though: a Cargo project's
`cargo check` or `cargo test` can fail purely because the host's `rustc` is
older than a workspace package's `rust-version`, which no change to the
resolution can fix. Both gates detect that shape of failure
(`detectRustToolchainGap()` in
[milestone_merge_gate.ts](../worker/deno/lib/milestone_merge_gate.ts)) and name
it as an environment fault — the installed and required versions, the packages
that demand the newer one, and `container/tools.json` as the pin to raise —
rather than sending it to the agent rung for a repair round it can never win
(Issue #3255). When only dependencies are too new, cargo adds its own "Either
upgrade rustc or select compatible dependency versions" hint: a `Cargo.lock`
change can fix that, so it stays an ordinary failure and the repair round is
still offered.

```mermaid
flowchart TD
    G["resolution gate"] -->|passed| P["push"]
    G -->|"unreachable module host (Issue #4422)"| P
    G -->|failed| R{"not a toolchain gap,<br/>a repair round left,<br/>and budget for one?"}
    R -->|"no"| E["escalate — both gate outputs,<br/>and why no repair ran"]
    R -->|"yes"| A["agent rung<br/>(gate output + merged commits)"]
    A --> F["fold into the merge commit"]
    F --> G
```

The loop is bounded at **two** rounds a cycle: one is demonstrably not enough
(`GRQ-AutoTrader#304` surfaced a second semantic conflict once the first was
reconciled), and an unbounded loop would spend the cycle. It spends the cycle's
_single_ agent grant (Issue #1693) rather than a fresh one, so a repair the
budget cannot cover is refused by name and the escalation says the repair was
never attempted. A tree the gate still refuses after the repair escalates once,
carrying **both** gate outputs — the first failure and the last — so a reader
can tell a repair that helped nothing from one that made it worse.

A tree the repair could not save is reset to the pre-merge commit and reported
with **both** halves: what the verification said and both sides prepared — what
each side exports, what each side tests, and which cases exist on one side only,
rather than the wall of `TS2304` that made #1542 nearly useless. A gate refusal
is not a conflict the budget can retry its way out of, so it is charged nothing
— and that is exactly why it needed its own conclusion (Issue #2388, below). A
tree with no type check or no unit suite verified nothing and is refused the
same way — a resolution that cannot be verified is not a resolution. There are
three exceptions, and each names what went unchecked. The first is a merge-only
cycle (Issue #4326): a host that cannot afford the cargo build marks its
`skipped` verdict `landUnverified`, the resolution is pushed with the `UNGATED`
note, and the report says the tree was not checked. The second is a cargo check
or cargo test that hits its time limit or cannot reach the crates registry
(Issue #4786). A timeout on a cold ephemeral target says nothing about the
resolution, so the step is left to CI and named as timed out rather than
refused. A registry gap is handled differently: cargo prints
`unable to update
registry` with a connection-class cause such as
`Could not resolve host:
index.crates.io`, and
[`detectCargoRegistryGap`](../worker/deno/lib/milestone_merge_gate.ts)
recognises that pair. The step is retried once with `--offline`, because the
local cargo cache may hold every locked crate. A tree that then verifies from
the cache counts as passed. If the offline run still cannot reach the registry,
the step is left to CI with the detail naming the registry and the cause line,
as a timeout is. A Deno timeout is still a failure. `checkMergedTree` runs a
timed-out cargo check once more first: the first run left compiled crates in the
target, so the retry resumes from them and can finish and verify a tree whose
only check is cargo. Only a second timeout, or an offline run that still cannot
reach the registry, is left to CI. A tree whose only checks are cargo and are
all left to CI this way is `skipped` and refused outside a merge-only cycle: an
automatic resolution requires a completed check (Issue #1559). The third (Issue
\#4422) covers a Deno task whose remote module host, or npm registry, this host
cannot reach, in the resolution gate's tasks and, under the condition below, in
the type check in `checkMergedTree` (Issue #4451). When a Deno task fails
because this host cannot fetch a remote module or npm package, deno prints a
failure header followed by a connection-class cause such as
`error sending request for
url`, `unsuccessful tunnel` or `dns error`. The
header is `error: Import
'<url>' failed.`,
`error: Failed caching npm package '<spec>'` (reported as `npm:<spec>`), or
`error: Failed loading <url> for package "<name>"` (Issue #4848).
`detectRemoteModuleGap` in
[milestone_merge_gate.ts](../worker/deno/lib/milestone_merge_gate.ts) reads each
line with ANSI colour stripped, so a coloured `error` prefix still matches
(Issue #4848). A line whose escape byte was already stripped upstream, leaving
bare `[0m`-style remnants, has them ignored wherever they sit in the line, so
the header still matches (Issue #4853). It reports a gap only when a
connection-class cause follows one of those headers. A 404, a certificate, a
checksum or a type error is still an ordinary failure and is refused. The
unreachable task is not counted as passed and is not repaired. Every other task
still runs, so a real failure elsewhere still refuses the resolution, and
`quality.sh` is never substituted for an unreachable unit suite. The resolution
then lands with the outcome field `suiteLeftToCi`. The push note is
`TESTS LEFT TO CI:`, naming the task and the cause, unless the type check was
also left to CI: the note then starts `CHECK LEFT TO CI:` and its detail names
the task too (the labels are checked in the order `UNGATED:`,
`CHECK LEFT TO CI:`, `TESTS LEFT TO CI:`, `CARGO SKIPPED:`). The escalation
comment says that task did not run and that the milestone PR's CI runs it. A
type check that cannot fetch its remote modules is left to CI only when another
project's check passed: `verifyResolvedTree` then carries it as `checkLeftToCi`,
and the report says the type check did not fully run rather than claiming it
passed (Issue #4444). A tree where nothing else was checked is `skipped`, and
the resolution is refused. The exception does not relax the rule for the tree:
the report names the task as not run, so nothing reads as verified. What the
triage decided, and why, is recorded on the merge commit and reported with the
outcome
([milestone_sync_conflict.ts](../worker/deno/lib/milestone_sync_conflict.ts)); a
resolution the worker made and verified is a report, never a `needs-human`
issue. A clean merge is pushed without ceremony and raises nothing.

**A gate refusal that cannot change must conclude** (Issue #2388,
[milestone_gate_wedge.ts](../worker/deno/lib/milestone_gate_wedge.ts)). The
`not-charged` verdict is right — the conflict is not answerable for a gate that
cannot verify the tree — but it means nothing is ever spent, so nothing ends on
its own (the refusal ceiling below bounds it, Issue #4328): one milestone was
claimed and dropped ~150 times in a day rebuilding the same correct resolution
for the same refusal, once per issue per hour. Three things close that loop, and
none of them asks a human:

1. **One attempt per milestone per run.** The setup phase syncs through
   `presyncMilestoneOnceForArming`, so fifteen issues of one milestone share one
   merge attempt rather than rebuilding it fifteen times.
2. **A repeat is a wedge, not a retry.** The ledger counts a refusal by
   _conflict key + gate verdict + default tip_ (`gateRefusal`). The same three
   twice over means the inputs have not changed, so `milestonePacedUntil` holds
   the milestone's issues back before a claim is made — until either side's tip
   moves, which is a different merge and re-arms the ladder. A landed sync
   clears it outright.
3. **The gate is what gets reported.** A wedge files **one** worker diagnostic
   in `stSoftwareAU/VibeCoder` so the _gate_ gets fixed, instead of a "needs a
   human" comment on an arbitrary sibling issue of the milestone, where nobody
   looks. For a public repository it names the repository, milestone, gate
   verdict and count. For a private repository, or when the visibility lookup
   fails, the title ends
   `a private fleet repo (<12 hex of sha256(repo + " " + branch)>)`; the issue
   or repeat comment retains only the count, timestamp and tip SHAs alongside
   generic context and fix text. The full report (repository, branches,
   milestone, conflict key, verdict and analysis) is redacted and written to the
   host log at `warn` (Issue #4780). A conflict is the worker's to resolve end
   to end.

Issue #4328 adds a bound that the wedge does not supply. A gate refusal of the
resolution is a refusal too: it is counted in `refusedCycles`, and once the sync
has been refused `MILESTONE_REFUSAL_CEILING` (3) cycles in a row, the next
refusal is charged as a failure and climbs to the hand-off. The wedge holds the
milestone's claims back; the ceiling is what ends the ladder on a cycle that
does run the sync. A cycle-budget deferral (`agent deferred: cycle budget`) is
not a refusal (Issue #4517): it is not counted in `refusedCycles` and never
climbs, and the branch waits for a cycle with the runway. It adds nothing to
either the ledger's `count` (the escalation streak) or `resolverDeclines`, which
only the resolver recovery ladder reads as prior declines, so the first agent
decline after any number of deferrals is attempt 1 of 3. A cargo-budget withhold
is also not a refusal and leaves `refusedCycles` unchanged (Issue #4588); unlike
a cycle-budget deferral, it advances `count`. A ledger written before this
change has no `resolverDeclines` and reads it as 0, so the decline count
restarts there.

```mermaid
stateDiagram-v2
    [*] --> Refused: gate refuses the resolution
    Refused --> Refused: same conflict, verdict and default tip
    Refused --> Wedged: refused twice — children held back,\none diagnostic filed in VibeCoder
    Wedged --> Refused: either tip moved — a different merge
    Wedged --> [*]: sync lands — ledger cleared
    Refused --> [*]: sync lands — ledger cleared
```

```mermaid
flowchart TD
    A[Sub-issue PR merges → closed count moves] --> B[Cooldown skipped: merge default down now]
    B --> C{Conflicts?}
    C -- no --> D[Push, no issue, no comment]
    C -- yes --> T{"Triage: superset /<br/>duplicate fix / union?"}
    T -- "left over" --> RU{"Dependency rules?"}
    RU -- "left over" --> AG{"Resolution agent?"}
    AG -- "fails or aborts" --> X["Abort — nothing pushed —<br/>charge the ledger, log the rung,<br/>post nothing (Issue #1778)"]
    X --> XB{"Budget exhausted?"}
    XB -- "no" --> XW["Retry on the next cycle"]
    XB -- "yes" --> XR["Hand off: rebuild first if a roll-back was already spent (Issue #4328), else the roll-back"]
    AG -- decided --> V["Commit the per-file rungs, then verify:<br/>#974 type check + check:manifests + unit suite"]
    T -- decided --> V
    RU -- decided --> V
    V -- red or unverifiable --> R[Reset to the pre-merge commit and escalate]
    V -- "unreachable module host (Issues #4422, #4441)" --> PU["Push, suiteLeftToCi or checkLeftToCi<br/>names what did not run"]
    V -- green --> P[Push]
    P --> F["Report the same cycle:<br/>decisions + both sides' commits"]
    PU --> F
    F --> G{Parent planning issue?}
    G -- open --> H[Comment on it]
    G -- closed --> RO["Reopen it (needs-human,<br/>never a pickup label)"] --> H
    G -- none --> C2{Oldest open child?}
    C2 -- yes --> H2[Comment on it]
    C2 -- no --> L["One log line —<br/>no issue is filed"]
```

**No milestone-sync outcome files an issue** (Issue #1769). Every escalation
lands on an issue that already exists, resolved by
[milestone_escalation_target.ts](../worker/deno/lib/milestone_escalation_target.ts):
the milestone's parent planning issue — reopened when planning has already
closed it, carrying `needs-human` and never a pickup label — else the
milestone's oldest open non-tracking child, else nowhere, which is one log line
and a streak marked escalated so the line is not repeated every cycle. Only a
comment that actually posted marks the streak escalated; one that threw is
retried. The old path filed one `needs-human` issue per branch and per
conflicting commit (#1754, #1756, #1764, NEAT-AI-scorer#612/#613,
GRQ-AutoTrader#120) and nothing ever closed them — so the two diagnostic titles
survive only as the search keys of the close-out in
[milestone_sync_diagnostic_closeout.ts](../worker/deno/lib/milestone_sync_diagnostic_closeout.ts):
a branch that syncs closes its own open **fleet-authored** diagnostics with a
comment naming the commit the branch now stands at. The author check is what
makes that safe — a same-titled issue somebody else opened is left alone.

The report is deduped on the default-branch commit that conflicted
(`conflictEscalatedSha` in the streak file), so the same conflict is reported
once while a conflict against a **new** commit is reported again. Only a report
that actually went out is remembered — an escalation that failed to post is
retried next cycle rather than marked done.

The **escalation** — the abort branch above, where no automatic rule can decide
— is deduped on the conflict itself instead (Issue #1786). Keying it on the
default branch's tip meant a busy repository looked like a new conflict every
few minutes: `stSoftwareAU/VibeCoder#1653` collected four copies of one analysis
in 36 minutes while its milestone PR stayed conflicting.
[`milestone_conflict_dedup.ts`](../worker/deno/lib/milestone_conflict_dedup.ts)
keys it on the milestone branch's tip plus the set of conflicted paths, and
writes that key into the comment as a
`<!-- vibe-milestone-sync-conflict key="…" -->` marker so a **second worker
host** — which has its own streak file and would otherwise repeat the report —
sees that it has already gone out. The marker is checked on whichever existing
issue the escalation resolves to above, not on a tracking issue the milestone
title may not name. A comment thread that cannot be read fails open: the
escalation is posted and the failure is named in the log, because losing a "only
a human can settle this" report is worse than a duplicate.

```mermaid
flowchart LR
    A[Unresolvable conflict] --> B["key = milestone tip + conflicted paths"]
    B --> C{Streak file already<br/>reported this key?}
    C -- yes --> D[Post nothing]
    C -- no --> E{Issue already carries<br/>the key's marker?}
    E -- yes --> D
    E -- no --> F[Comment the analysis,<br/>record the key]
```

#### 🚦 The merged tree is type-checked before it is pushed

Git reporting no conflict says only that each side of the merge is internally
consistent — not that their combination is. The same callback wiring was deleted
from `run_core.ts` three times by a clean sync merge, and because `milestone/*`
carries no required checks nothing downstream caught it either (#928, #796).
[milestone_merge_gate.ts](../worker/deno/lib/milestone_merge_gate.ts) closes
that gap: after the merge commit is created locally and **before** the push, the
merged tree is type-checked with the repository's own gate — its
`deno task check` where the manifest defines one, otherwise a whole-tree
`deno check`. **Every** Deno project in the tree is checked, not the first one
found: this repository carries `container/deno-seed/deno.json` beside
`worker/deno/deno.json`, and checking whichever the filesystem returned first
would pass a broken worker tree behind a one-file seed project. A nested Deno
project is its own project unless an outer manifest declares a `workspace`: Deno
takes its configuration from the directory it runs in, not from each file. So an
outer manifest with no `check` task above a nested Deno project gets no
whole-tree `deno check` of its own, which would apply the outer configuration to
the nested project's files; the nested project is checked with its own (Issue
\#5749). The conflict-resolution gate and the merge fast checks share that
project list, so they now also run a nested project's own tasks (its `test`,
`check:manifests` and so on) in its own directory. The fast checks still run
`fmt --check` and `lint` for the omitted outer project, but no type check.

```mermaid
flowchart TD
    A[Merge default into milestone] --> B[Type-check the merged tree]
    B -- passes --> C[Push, or raise a sync PR]
    B -- no Deno project --> D["Push, logged UNGATED<br/>(nothing verified the tree)"]
    B -- fails or cannot run --> E[Reset to the pre-merge commit]
    E --> F["Report the failure loudly<br/>(WARNING log, sync_failed self-heal event)"]
    F --> G{Did the check run<br/>and reject the tree?}
    G -- yes --> H["Charge one attempt of the<br/>conflict budget (3)"]
    G -- "no: timed out, could not run,<br/>tree unreadable, Rust too old" --> I["Not charged: counted in<br/>refusedCycles, re-checked next cycle"]
    H -- budget spent --> J["Hand-off: rebuild or roll-back,<br/>plus the merge-fallback flag —<br/>no needs-human comment"]
    I -- fourth refusal in a row --> J
```

Three properties matter:

- **Nothing unverified is published.** A check that cannot be run — a spawn
  failure, a timeout past its limit (300 s for a Deno project,
  `MERGE_GATE_TIMEOUT_MS`; 900 s for a Cargo project,
  `CARGO_MERGE_GATE_TIMEOUT_MS`, Issue #4787), a working tree that cannot be
  read — counts as a failure, not a pass: absence of a failure is not success.
  The deliberate exceptions are the merge-only cycle of Issue #4326 on a tree
  that holds a cargo project, described after this list; a cargo check that
  still times out after one retry, or still cannot reach the crate registry
  after its `--offline` retry (Issue #4786), which is left to CI because neither
  says anything about the resolution; and a Deno check whose remote module host
  this host cannot reach, which is reported as not run rather than counted as
  passed. In the resolution gate (Issue #4422, described in the merge-down
  section above) the resolution lands with `suiteLeftToCi` and the
  `TESTS LEFT TO CI:` note, naming such a task, unless the type check was also
  left to CI, when the note starts `CHECK LEFT TO CI:` and its detail names the
  task. `checkMergedTree` leaves such a type check to CI too (Issue #4451). When
  another project's check passed, the verdict is `passed` with `checkLeftToCi`
  set, and the push carries a `CHECK LEFT TO CI:` note (Issue #4444). When
  nothing else was checked, the verdict is `skipped`: on a clean merge the tree
  is pushed with the `UNGATED:` note, like the flowchart's no-Deno-project path,
  and only the resolution path (`verifyResolvedTree`) refuses it.
- **The refusal leaves no residue.** The local branch is reset to the commit it
  stood at before the merge, so the next cycle starts from the remote head
  rather than a half-merged tree. The pre-merge SHA is read _before_ merging and
  the sync refuses to merge at all without it, since a merge it could not roll
  back is one it must not start.
- **It hands nothing to a human.** A tree the repository's own check rejects is
  a conflict git could not see (Issue #4304), so `judgeSyncFailure` charges it
  one attempt of the conflict budget, exactly as it charges a textual conflict,
  and once the budget is spent `handOffSpentBudget` rebuilds or rolls back the
  branch and files or appends the one `merge-fallback` flag. A check that could
  not verify the tree — it timed out, could not be run, could not read the tree,
  or needed a newer Rust toolchain — is not charged (Issue #4847): it is counted
  in `refusedCycles` and re-checked next cycle, and once
  `MILESTONE_REFUSAL_CEILING` (3) refusals in a row are on the ledger the next
  one is charged and goes to the same hand-off. No needs-human comment is
  posted, and the `MILESTONE_SYNC_ESCALATION_THRESHOLD` streak comment that an
  ordinary sync failure earns is skipped for a gate failure; until the hand-off,
  the WARNING log and the `sync_failed` self-heal event are the report. The
  streak file's `gateEscalated` flag belonged to the first-occurrence comment
  this replaced: nothing sets it now, and a landed sync drops it.

A repository with no Deno project is still synced, but the outcome says
`UNGATED` so an unchecked push never reads like a checked one.

When the ephemeral cargo root is over its budget (Issue #4326), the sync runs in
merge-only mode for that cycle, but only on a tree that holds a cargo project,
because only a cargo build writes to the ephemeral cargo root. A repository with
no cargo project keeps its own check and the normal agent. In a mixed tree the
Deno checks and unit suites remain required (bar the unreachable-module case of
Issue #4422); only cargo checks and cargo unit suites wait for CI. In a
cargo-only tree, a conflict-free merge is pushed with the same `UNGATED` note,
and the milestone PR's own CI builds it. So is a conflict the deterministic
rules settle: the resolution gate reports a `skipped` verdict marked
`landUnverified`, which `judgeResolutionVerdict` lets through where it would
otherwise refuse an unverified resolution. A conflict that needs the agent is
not landed in that cycle: the agent is free to run the very cargo build the host
cannot afford, so it is not offered. Each such withhold is not a refusal, is not
counted in `refusedCycles`, is never charged and never climbs the recovery
ladder (Issue #4588): the branch waits for the host's disk, as every other disk
stop does. A Deno check that cannot reach its module host is left to CI by both
the merge gate and the resolution gate (Issues #4422 and #4451), never charged
as a refused tree. See
[HOST_DISK_BUDGET](CONTAINER.md#host_disk_budget-merges-without-the-build-issue-4326).

#### 🪦 The sync never resurrects a deleted file

A **squashed** sync applies the default branch's content under a single-parent
commit, so the default branch never becomes an ancestor of the milestone branch.
Every later merge then takes its merge base from before the sync, and a deletion
the default branch made in the meantime arrives as a modify/delete conflict
rather than as a deletion — where "keep the file" looks conservative and is
exactly wrong. That is how `lib/fleet_health.ts` and its test returned to
`milestone/863` (Issue #1048).

Three defences, each independent of the others:

- **The sync PR lands as a merge commit.**
  [`mergeMethodFlagForHead`](../worker/deno/lib/milestone_sync_pr.ts) answers
  `--merge` for a `sync/milestone-*` head **whose head branch lives in this
  repository**, and `--squash` for every other PR; `pr_auto_merge.ts`,
  `direct_merge.ts` and `pr_manager.ts` all route their `gh pr merge` through
  it, so no arming path can quietly squash a sync. A `milestone-fix/**` head on
  a `milestone/**` base is the exception: it takes its method from
  [`milestoneFixMergeMethod`](../worker/deno/lib/milestone_fix_pr.ts) instead, a
  merge commit when its head merges the default branch (Issue #3596). The sweep
  and the direct merge read it for same-repository heads only. Where merge
  commits are forbidden it is refused (a warning or a failed result, never a
  squash). The same-repository condition is Issue #1249, finding 10: a fork
  chooses its own branch names, so the name alone cannot select a deviation on a
  path that bypasses branch protection. A sync-shaped head that fails it is
  squashed with `forkSyncDowngradeWarning` — loudly, by the same rule as the
  setting-based downgrade below. A repository that forbids merge commits
  (`allow_merge_commit: false`, or a ruleset whose `allowed_merge_methods` omits
  `merge`) cannot take one, and there the sync is armed as a squash with a
  **warning naming the setting** — never a quiet downgrade. Refusing outright
  would leave the branch drifting; the detector below is what catches the
  consequence instead.
- **Modify/delete resolves as a delete.**
  [`merge_conflict_stages.ts`](../worker/deno/lib/merge_conflict_stages.ts)
  reads `git ls-files -u` for each conflicted path: no incoming stage means the
  default branch deleted the file, so the resolution is `git rm`, not
  `git checkout --theirs` followed by staging the working-tree copy. A path
  whose stages cannot be read fails the whole resolution rather than being
  guessed at, and every deletion is named in the sync's outcome message.
- **A resurrection is detected directly.**
  [`resurrected_file_check.ts`](../worker/deno/lib/resurrected_file_check.ts)
  reports every file present on a branch, absent on the default branch, and
  deleted by a commit already in that branch's ancestry. The ancestry test is
  what separates a resurrection from a branch that is merely behind. The
  `check-resurrected-files` command exposes it, and the `milestone-resurrection`
  job runs it on PRs into `milestone/*` and on the rollup PR.

#### ⏳ A sync PR never outlives the branch it targets

A sync PR merges the default branch **into** a milestone branch, so it is the
one PR the fleet raises that must never target the default branch. GitHub does
not close the PRs pointing at a branch it deletes on merge — it **retargets**
them to the default branch (`automatic_base_change_succeeded`), carrying their
approvals and their auto-merge arming with them. `VibeCoder#1957` reached `main`
that way fourteen minutes after the milestone's final PR merged: a squash
remnant whose only diff reverted the milestone's own work, approved a minute
later by a reviewer working through the day's PRs, and stopped from landing only
by an unrelated red shard (Issue #1967).

[milestone_sync_pr_retirement.ts](../worker/deno/lib/milestone_sync_pr_retirement.ts)
closes the sync PR at each of the three moments it stops being useful, and the
`gh pr close --delete-branch` takes the sync branch with it so nothing can be
re-raised or retargeted from it:

```mermaid
flowchart TD
    S["Sync sweep raises<br/>sync/milestone-x → milestone/x<br/>(auto-merge armed)"]
    S --> D{What happens next?}
    D -- "sync lands by direct push" --> E["closeLandedMilestoneSyncPrs:<br/>diff is empty → close"]
    D -- "milestone completes" --> R["retireMilestoneSyncPrs:<br/>close before the final PR<br/>is raised, and after it merges"]
    D -- "neither, and the base is deleted" --> G["GitHub retargets the PR<br/>onto the default branch"]
    G --> M["enableAutoMerge:<br/>closeRetargetedSyncPr —<br/>closed, never merged"]
    style G fill:#9d0208,stroke:#6a040f,color:#fff
    style M fill:#2d6a4f,stroke:#1b4332,color:#fff
```

- **The sync landed another way.** A direct push that succeeds leaves the
  earlier cycle's PR open with nothing to merge and auto-merge still armed.
  "Nothing to merge" is `ahead_by == 0` on the compare endpoint, never the PR's
  file list: GitHub computes a diff asynchronously, so a PR raised seconds ago
  reports no files for a moment, and `ahead_by` counts _commits_ — so the merge
  commit a sync exists to contribute (the ancestry of Issue #1048, not the file
  changes) keeps the PR open. A comparison that cannot be read closes nothing,
  because "could not tell" is never "empty".
- **The milestone is finishing.** `milestone_completion.ts` retires the sync PR
  **before** it raises the final PR — the retarget happens in the window between
  that PR merging and GitHub deleting the branch, so the sync PR has to be gone
  beforehand — and again once the final PR is confirmed merged.
- **Defence in depth.** The refusal sits in
  [`enableAutoMerge`](../worker/deno/lib/pr_auto_merge.ts), the one door every
  arming path goes through — the priority 1.65 sweep, the PR-maintenance scan,
  the CI-fix re-arm and `pr_manager` — and _before_ the unprotected-base direct
  merge, which would otherwise land the PR without GitHub's arming at all. A
  `sync/milestone-*` head on the default branch is closed with the reason posted
  on the PR, and the attempt returns `closed_retargeted_sync`, which the
  maintenance scan classifies as `sync_pr_retired`: nothing to wait for, nothing
  to escalate. Two conditions keep the destructive verb honest — the head must
  live in **this repository** (a fork names its own branches, Issue #1249), and
  a default branch that cannot be read, or a sync PR whose own base cannot be
  read (Issue #3614), defers as `sync-base-unreadable` rather than arming,
  because the one PR that must never merge into the default branch is the one
  whose base could not be compared with it.

  Two details make that reachable and make it stick. `ensureAutoMergeOnOpenPrs`
  skips a PR that already has auto-merge armed — except a `sync/milestone-*`
  head, because carried-over arming is precisely the state a retargeted sync PR
  is found in. And every close here **disarms first**
  (`gh pr merge --disable-auto`), so a close GitHub refuses leaves a PR that can
  no longer land rather than one that still can.

#### Red default branch: hold sync PRs, repair once (Issue #5437)

When the default branch is red, every `sync/milestone-*` PR inherits the
failure, and so does any other PR into the default branch that fails a check the
default branch also fails. The CI-fix scan used to hand each of those PRs to the
CI-fix agent separately, so the same fix was written onto a sync branch and onto
the default branch. `findFailedCiChecks` now holds those inherited failures and
repairs the default branch once, through one repair PR, or through a human fix
PR that already passes them
([`red_default_branch_repair.ts`](../worker/deno/lib/red_default_branch_repair.ts)).

```mermaid
flowchart TD
    S["Red PR check"] --> K{"Sync PR?"}
    K -- no --> N{"Red on the default tip and its merge base?"}
    N -- yes --> H
    N -- "no, or unreadable (warned)" --> O["Ordinary path: CI-fix agent"]
    K -- yes --> A{"Sync head vs default branch"}
    A -- "on-default: identical or behind" --> H["Inherited: held"]
    A -- "contains-default: ahead" --> T{"Same check red on the default tip?"}
    T -- yes --> H
    T -- no --> O
    T -- "tip unreadable" --> U["Stand down this scan, retried next scan"]
    A -- "diverged" --> X{"Tip green on this PR's checks?"}
    X -- yes --> M["Merge the default branch into the sync branch, server-side"]
    X -- no --> D["Stale: held for the repair PR on its red checks, no CI-fix target, no merge yet"]
    A -- "unknown" --> U["Stand down this scan, retried next scan"]
    H --> F{"Head behind the tip?"}
    F -- yes --> FF["Fast-forward to the tip, force=false"]
    H --> R{"Tip red on a held check?"}
    R -- yes --> G{"Open human (not fleet or bot) fix PR whose title or branch names a held check, or which references a held PR, green on every held check or still running with none failed?"}
    G -- yes --> C["One status comment, edited in place; no repair PR"]
    C --> W["A fleet status on any other PR is withdrawn, naming the fix"]
    P --> W
    G -- no --> P["One repair PR per repo: fix/red-default-branch-sha12"]
    P --> Q["Its own red CI goes to the CI-fix agent first"]
    style P fill:#2d6a4f,stroke:#1b4332,color:#fff
    style C fill:#2d6a4f,stroke:#1b4332,color:#fff
    style U fill:#9d0208,stroke:#6a040f,color:#fff
```

- **Held, not handed over.** An inherited check is skipped with the reason
  `inherited-red-default-branch` and is not returned to the CI-fix agent. An
  on-default head (identical or behind the tip) holds every failing check on it.
  A contains-default head (ahead: a fresh merge of the current tip) holds only
  the checks the default tip also has red. A sync-only failure, one the tip does
  not share, takes the ordinary path and is still fixed.
- **Non-sync PRs into the default branch.** A PR into the default branch that is
  not a sync PR is held for a check only when that check is red on both the tip
  and the PR's merge base with the default branch. The merge base is read with
  `gh api repos/<repo>/compare/<default>...<head> --jq .merge_base_commit.sha`,
  then the merge base's failed check runs are read, once per merge-base sha for
  the scan. A PR cut from a green commit that breaks a check itself is therefore
  not held, even when the tip is red on that check. Both reads happen only when
  such a PR has a failing check that would otherwise be pushed, and the merge
  base is read only for a check the tip already has red. If a read fails, or the
  merge base is not a full commit SHA, the PR takes the ordinary path with a
  warning quoting the cause. It is never held on unknown.
- **Diverged is stale: held while main is red, refreshed once main is green.** A
  diverged head lacks commits the default branch has since gained, so its
  failures are never handed over. They are logged as `stale-sync-head`. While
  the tip is red on any of the PR's candidate checks, the PR is held for the one
  repair PR with those red-on-tip checks, so the status lists it. Once the tip
  is green on the PR's candidate checks, the default branch is merged into the
  sync branch with `POST repos/<repo>/merges` (base the sync branch, head the
  default branch). That adds a merge commit and destroys nothing. The PR gets no
  CI-fix target this scan, since its CI reruns on the new head. A refused merge,
  for example a conflict, is logged and the milestone sync lane retries on its
  next cycle. If the tip's red checks cannot be read, no merge is attempted and
  the PR is not held this scan.
- **Unknown stands down.** If the ancestry cannot be read, the sync PR gets no
  CI-fix target this scan and a warning names it. An unreadable tip check-run
  read stands down a contains-default head the same way. An on-default head
  stays held, but no repair PR is opened while the tip's red checks cannot be
  read, so held PRs wait for the next scan. "Could not tell" never hands a PR
  over.
- **Refresh is fast-forward only.** A held sync head behind the tip is moved
  with `PATCH git/refs/heads/<branch>` and `force=false`, so GitHub refuses
  anything that is not a fast-forward and no commit is lost. Once a repair
  lands, the stale sync PRs pick it up on the next scan.
- **A human fix that is green, or still running, is adopted, not duplicated.**
  Before a repair PR is opened or adopted, the open PRs against the default
  branch are listed (`gh pr list --base <default> --state open`, limit 30). A
  candidate is one that is not a sync or repair PR, is not held, is by a login
  outside the fleet and not a bot account, names a held check or a held PR
  (below), and whose head contains the default branch's tip (the compare status
  is `ahead`, so a stale branch cut before the red commit does not count). The
  first candidate whose head commit has succeeded on every held check is the
  fix, and a green fix always wins. Failing that, the first candidate with no
  held check completed without `success`, `neutral` or `skipped` (so `failure`,
  `timed_out` and `cancelled` all count) and at least one check run not yet
  `completed` that started within two hours (`RUNNING_FIX_WAIT_MS`) is the
  pending fix. A fleet or bot PR is never the fix on either path, green or
  running: it is skipped with an info log naming its author (previously only the
  pending path excluded them, so a fleet PR green on a diff-scoped check could
  be adopted). A candidate names a held check when its title or head branch
  contains the check name (case-insensitive, a whole token: the characters
  either side are not ASCII letters or digits). The body does not count for
  check names, because PR bodies routinely mention generic check words such as
  "quality gate", and a held check may be called `gate`. A candidate names a
  held PR when its title, body or head branch contains `#N` not followed by
  another digit. A candidate naming neither is skipped with an info log, on the
  green and the pending path alike, because a diff-scoped check such as gitleaks
  (which scans only `base.sha..head.sha`) passes on any PR that adds no finding,
  so green alone does not show the PR fixes main. #5434 qualified because its
  branch `fix/gitleaks-allow-5310-fixtures` and title name gitleaks. The list
  reads `title` and `body` as well, and a row missing either field fails the
  read (the scan falls back to the repair PR). A held check may not exist yet
  while CI is in flight (the `gate` check runs after the others), so an absent
  one is not a failure. A run with no usable start time does not hold the
  repair. A candidate whose ancestry cannot be read is skipped with a warning
  quoting the error. The status is then kept as one comment on it, carrying the
  `vibe-red-default-branch-hold` marker, and no repair PR is made. The status is
  the newest comment by a fleet login whose body ends with a marker. If it
  carries the identical marker (the tip and the held set), a repeat scan writes
  nothing. If it carries a different marker, it is edited in place with
  `PATCH repos/<repo>/issues/comments/<id>`, so a changed held set never adds a
  second status comment. With no such comment, one is posted. Comments by other
  logins are ignored, and the fix PR's body is never edited. A failed list,
  successful-check read or comment read is logged with its error, and the
  worker's repair PR path runs instead. A failed check-run states read is logged
  with its error, that candidate is not waited on, and the search goes on to the
  next candidate. A failed post or edit is logged with its error and no repair
  PR is made this scan; it is retried next scan. Once a fix is adopted, the
  worker's own repair PR in that repo is not handed to the CI-fix agent in the
  same scan, since that would write the same fix twice. Its failure is skipped
  with the reason `red-default-branch-fix-adopted`.
- **One fix status stands.** A pending fix's status says its CI is still running
  and that the fleet cannot tell whether it fixes the failure, and its marker
  carries `state="pending"`, so the status is edited to the green wording once
  the PR turns green. Once the fix is settled (an adopted PR, the worker's
  repair PR, or neither when the repair could not be opened), every other open
  PR against the default branch, except sync and repair PRs, is checked. Its
  newest fleet status comment, when it still carries the hold marker, is edited
  in place (`withdrawSupersededFixStatuses` in `red_default_branch_repair.ts`)
  to say the PR is no longer taken as the fix and to name the fix now waited on.
  The withdrawn comment ends with a `vibe-red-default-branch-withdrawn` marker
  naming the tip and that fix. It is edited again only when either changes, and
  a PR adopted again has the same comment edited back. This reads the comments
  of up to 30 PRs on each red scan. A failed list, read or edit is logged with
  its error, and the next scan tries again.
- **One repair PR.** A repair PR is raised only when the tip itself is red on a
  held check, and no human (not fleet or bot) fix PR was found whose title or
  branch names a held check, or which references a held PR, and that is green on
  every held check or still running with none failed. It is an empty commit on
  the tip (GitHub refuses a PR with no commits), on a
  `fix/red-default-branch-<sha12>` branch, opened against the default branch. A
  later scan adopts an open repair PR with that prefix (the lowest number)
  rather than opening another: one in the scan's listing, or else one found by a
  direct `gh pr list --search head:fix/red-default-branch-` lookup, so a
  needs-human repair PR or a scan scoped to one PR never opens a second. An
  unreadable lookup opens nothing that scan. Its body is replaced by the status
  only when the `vibe-red-default-branch-hold` marker differs. A human-authored
  fix PR is never edited, only commented on. If that branch already exists
  without an open PR, the create step fails and is logged each scan until the
  branch is deleted.
- **A repair PR that does not reproduce the failure.** A check that scans only
  the PR's own commits (gitleaks runs over `base.sha..head.sha` on a pull
  request) passes on the empty repair commit while the tip stays red. When an
  adopted repair PR has no failure of its own on a held check, the lowest held
  PR's failing check run (its id, name and annotations) is handed to the CI-fix
  agent as a failure of the repair PR, on the repair branch. A repair PR opened
  in the same scan is left to its own CI first. So is a repair PR that already
  carries a fix (its branch changes files against the default branch, read
  through `compare/<default>...<repair branch>`), which waits for its CI and
  merge, and one whose held check is still running. An unreadable read hands
  nothing over and warns with the `gh` error. Once that check run's retry budget
  is spent, the scan warns that the default branch needs a human and logs
  `red-default-branch-repair-needs-human` instead of handing it over again.
- **Status wording.** The status reads "holding sync PRs" when every held PR is
  a sync PR, and "holding PRs" when any held PR is not one.
- **Top priority.** A failure on the repair PR is returned before any other
  default-branch failure. The `top-priority` label is never applied; it is
  reserved for workflow use.

#### 🎟️ The conflict attempt ledger a milestone branch spends

A milestone branch that conflicts with the default branch gets the same **budget
of three concluded attempts, with no wait between them** (Issue #2305; the
budget moved from two to three, and the shared tally, under Issue #2996) that a
conflicting PR gets:
[milestone_sync_streak.ts](../worker/deno/lib/milestone_sync_streak.ts) exports
`MILESTONE_CONFLICT_ATTEMPT_BUDGET` as
[`CONFLICT_RESOLUTION_BUDGET`](../worker/deno/lib/merge_conflict_markers.ts)
itself — one constant, two consumers, so the two ladders cannot drift apart
(Issue #1766). The milestone ledger's own pacing is unchanged by Issue #2996: it
is host-local and still has no wait between its concluded attempts; the 2-hour
owner-check spacing described in
[the merge-conflict workflow](workflows/merge-conflicts.md#-the-shared-three-attempt-budget-and-the-owner-check-window)
applies only to the PR scan's shared, PR-side tally.

A PR carries its attempt history in marker comments on the PR. Since Issue #2998
the sync does the same when its branch is the head of an open PR —
`readMilestoneHeadPr` in
[milestone_sync_pr_budget.ts](../worker/deno/lib/milestone_sync_pr_budget.ts)
reads the shared budget from that PR's own trusted markers, and the sync records
each attempt there (`pass="sync"` plus its conclusion) exactly as the ladder
does, so the PR-marker budget takes precedence over the local ledger whenever
one exists — including the hand-off decision on a spent budget. There is no
\#2311-style re-arm for the PR budget; only a `resolved` marker resets the PR's
tally. A milestone branch with **no** open PR still has nowhere to write one, so
for it the ledger is persisted per branch in `milestone_sync_failures.json`
beside the failure streak and survives worker restarts; a PR or its comments the
sync could not read also falls back here, with a logged warning. The sync pass
writes `lastSyncedDefaultSha` through it for the cadence gate (Issue #1776) and
charges the conflict _attempts_ around every merge it makes (Issue #1778). Each
entry carries `conflictAttempts` (concluded failures), `attemptOpenedAt` (an
attempt that opened and has not concluded), `lastAttempt` (`at`, `outcome`,
`reason`, `defaultSha`, and — since Issue #2311 — `host`, `timings` and
`analysis`), `failedAttempts` (every charged run of the budget currently being
spent, which is what the `merge-fallback` flag reports), `fallbackDefaultSha`
(the default tip a roll-back that could not merge already answered for),
`gateRefusal` (the resolution-gate verdict the branch is repeating —
`conflictKey`, `reason`, both tips, the consecutive `count` and whether the
worker diagnostic has been `reported`, Issue #2388), `lastSyncedDefaultSha` and
`rollbacks`, plus three fields Issue #4328 adds: `refusedCycles` (consecutive
not-charged refusals, zeroed by a charged conclusion or a landed sync; a
cycle-budget deferral or cargo-budget withhold is not a refusal and leaves it
unchanged, Issues #4517 and #4588), `rollbackFailures` (lifetime roll-backs that
could not merge) and `rebuilds` (lifetime milestone rebuilds on the branch), and
`resolverDeclines` (charged verdicts for which `climbsRecoveryLadder` holds;
only the resolver recovery ladder reads it, Issue #4587). An older file without
`resolverDeclines` reads it as 0. Every field is optional and every malformed
field is dropped, so a file written before the ledger existed loads as a branch
with an unspent budget rather than failing the whole load — and a `deferUntil`
an older worker wrote is dropped on load, so a cooldown that no longer exists
cannot pace a branch (Issue #2305).

Three rules decide what the ledger does, and each is a pure helper:

- **Only a concluded failure is charged.** `openConflictAttempt` records that an
  attempt started and charges nothing; `concludeConflictAttempt` charges one
  attempt for a `failed` outcome and nothing for `disrupted` or `not-charged`.
  An attempt left open reads as disrupted on the next cycle — the run died
  before the conflict was judged, so the conflict was never actually tried (the
  PR ladder's marker rule from #395 and #1693).
- **An unconfirmed landing is never charged as the conflict itself, but it is
  still a failure.** Before the sync reports a conflict it re-reads the
  milestone tip and accepts it only when the tip equals or contains the merge
  commit, or an open sync PR's head holds it (`confirmSyncLanding` in
  `milestone_sync_landing.ts`, Issue #2998). Anything else — including a tip
  that could not be read at all — concludes the open attempt `not-charged`
  rather than `failed`, since the merge itself may well have succeeded, and
  posts no report; `recordSyncFailure` still records it against the failure
  streak, and a `WARNING` names both the expected merge SHA and the observed tip
  SHA. The cycle counts the branch as **failed**, not synced. With an open PR on
  the milestone branch, the attempt is still charged to that PR as a failed
  `pass="sync"` marker (Issue #2998); with no open PR it concludes the local
  ledger attempt `not-charged` as above.
- **A failure paces nothing.** A `failed` conclusion charges one of the three
  attempts and writes no deferral (Issue #2305): the branch is due again on the
  very next cycle, and the budget itself — three runs, then the hand-off (a
  rebuild or the roll-back) — is what bounds the retrying, and the refusal
  ceiling bounds the refused cycles (Issue #4328). `isConflictAttemptDue` is
  therefore "no attempt is open on this host"; a sibling host's live attempt is
  refused by the sync claim (`milestone_sync_claim.ts`), which is cross-host as
  the ledger is not. A moved tip never refills `conflictAttempts` **while the
  ladder still has somewhere to go**: resetting on every tip move would refill
  the budget faster than a busy default branch could let the ladder spend it.
  The one exception is a branch whose roll-back **could not merge** (Issue
  #2311), which parks the ladder until the default tip moves instead of asking a
  human to release it; the next spent budget on that branch is then offered a
  rebuild first (Issue #4328). That fallback records the tip it answered for in
  `fallbackDefaultSha`, and a default tip that has moved past it re-arms the
  three runs — new commits are a different merge, and the same `merge-fallback`
  flag collects what they find. The alternative was a branch that sat out every
  remaining cycle for ever with nobody asked to look at it; the cost is bounded
  by the default branch's own cadence — one re-arm per default push, never one
  per sync cycle.
- **A landed sync, a landed rebuild, a landed roll-back or that fallback re-arm
  zeroes the budget.** `resetConflictLedgerOnSuccess` is the one thing that
  returns `conflictAttempts` to zero; the lifetime `rollbacks`,
  `rollbackFailures` and `rebuilds` counts survive, because they describe the
  branch rather than the conflict that just ended, while `failedAttempts`,
  `fallbackDefaultSha` and `refusedCycles` go with the budget or streak they
  describe (Issue #4328). A landed sync or rebuild also drops
  `resolverDeclines`; a fallback re-arm or landed roll-back carries it over so
  the recovery ladder retains its place (Issue #4587). Because `rollbacks` and
  `rollbackFailures` survive, every later spent budget on a branch that has
  rolled back is offered a rebuild first.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Open: openConflictAttempt
    Open --> Idle: conclude disrupted / not-charged<br/>(budget untouched; a refusal counts refusedCycles)
    Open --> Idle: conclude failed<br/>(+1 attempt, due again at once)
    Idle --> Exhausted: conflictAttempts == budget (3)
    Open --> Idle: resetConflictLedgerOnSuccess
    Exhausted --> Idle: resetConflictLedgerOnSuccess
```

##### What the sync pass charges, cycle by cycle

[milestone_branch_sync.ts](../worker/deno/lib/milestone_branch_sync.ts) spends
those helpers around every merge it makes (Issue #1778). Before the merge it
concludes any attempt a previous run left open as `disrupted` — that open marker
is exactly what `conflictAttemptDue` reads, so concluding it is what makes the
branch due again — and then opens an attempt and **persists it before the merge
starts**, so a run killed mid-merge leaves the marker the next cycle reads.

The conclusion is decided by `judgeSyncFailure`, and only one shape of failure
is the branch's to answer for:

| What the merge did                                                                                                                                               | Ledger outcome                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conflicted and every rung left it undecided                                                                                                                      | `failed` — one attempt charged, due again next cycle                                                                                                                                                                                                                                                                                                                                           |
| The agent ran out **its own** timeout                                                                                                                            | `failed` — the rung was climbed and the conflict beat it (Issue #2305)                                                                                                                                                                                                                                                                                                                         |
| The **worker** ended the run at the cycle deadline                                                                                                               | `disrupted` — nothing was judged, so nothing is charged (Issues #1693, #2305)                                                                                                                                                                                                                                                                                                                  |
| Conflicted with too little of the cycle left to cover a rung                                                                                                     | `not-charged` — `agent deferred: cycle budget` (Issue #2309); not counted in `refusedCycles` and never climbs: the branch waits for a cycle with the runway (Issue #4517)                                                                                                                                                                                                                      |
| Conflicted and the agent is withheld by the cargo budget                                                                                                         | `not-charged` — not counted in `refusedCycles` and never climbs; the branch waits for disk (Issue #4588)                                                                                                                                                                                                                                                                                       |
| Merge gate refused the merged tree because the repository's own check genuinely failed (`isMergeGateFailure`, cause `tree-check-failed`)                         | `failed` — one attempt charged, as for a textual conflict; reason `the merge gate refused the merged tree (the repository's check failed)` (Issues #4304, #4847)                                                                                                                                                                                                                               |
| Merge gate could not verify the merged tree (`isMergeGateFailure`, causes `check-timed-out`, `check-could-not-run`, `tree-unreadable`, `rust-toolchain-too-old`) | `not-charged` — counted in `refusedCycles` and re-checked next cycle; the fourth consecutive one is `failed` and climbs to the hand-off, as a repeated resolution refusal does; reason `the merge gate could not verify the merged tree (the check timed out \| the check could not be run \| the tree could not be read \| Rust toolchain too old)` (Issues #4304, #4847)                     |
| Merge gate refused the resolution (`gateFailure`)                                                                                                                | `not-charged` — counted in `refusedCycles`, and the fourth consecutive one is `failed` and climbs to the hand-off (Issues #4328, #4517); the gate keeps its own escalation, reported once; the reason is `the merge gate refused the resolution (<cause>)`, naming the gate's cause with the same phrases as the merged-tree rows (Issue #5162), and bare when the escalation carries no cause |
| A repository ruleset declined the push (`isRuleViolationPush`)                                                                                                   | `not-charged` — `push rejected by ruleset`                                                                                                                                                                                                                                                                                                                                                     |
| Any other git failure                                                                                                                                            | `not-charged` — `non-conflict git failure: …`                                                                                                                                                                                                                                                                                                                                                  |
| Merged                                                                                                                                                           | `resetConflictLedgerOnSuccess`                                                                                                                                                                                                                                                                                                                                                                 |

**Nothing is posted while an attempt remains.** A conflict failure produces one
log line — `conflict attempt n of 3 failed at rung <rung>` — and no comment, no
label and no issue. The per-conflict analysis escalation Issue #1559 posted on
the first conflicting commit is gone: it fired before any of the automatic
attempts had been spent, which is exactly the "needs-human while a rung remains"
this budget removes. On the last concluded failure the branch is handed off by
`handOffSpentBudget` (Issues #1781, #4328): when a roll-back was already spent
on the branch (`rollbacks` or `rollbackFailures` above zero) it is first rebuilt
by `abandonAndRebuildMilestone`, and a rebuild that fails falls through to the
roll-back (`executeRollback`, Issue #1781). The same hand-off runs from the skip
site, so a budget spent by the child run's pre-cut sync is handed off rather
than left for a roll-back that never runs, for a branch with no open PR, unless
a roll-back that could not merge is already waiting for the default tip to move
(`fallbackDefaultSha`, Issue #2311). **Both outcomes file or append the one
`merge-fallback` flag** first (Issue #2311), so it reports the budget that was
actually spent, and the flag's number is linked from the notice that follows. On
`merged: true` the ledger is reset, `rollbacks` is incremented and the reverted
SHAs are recorded; on `merged: false` the notice goes out with **no**
`needs-human` label, the budget stays spent, and `fallbackDefaultSha` records
the tip answered for so a moved default branch re-arms the three runs. A
`merged: false` also increments `rollbackFailures`, which is what makes the next
spent budget on the branch a rebuild first. Without a clone git runner the
default still logs `budget exhausted: roll-back not yet available`.

**Every behind branch is offered the agent rung; the budget decides** (Issue
\#2309). `grantAgentRun` decides it, and it is the merge-conflict drain's rule
with **both** halves:

- **A floor.** A rung is not started at all unless the handler's remaining
  budget, less the `DEFAULT_CONFLICT_ATTEMPT_OVERHEAD_MS` a resolution spends
  outside the agent, still covers `DEFAULT_MIN_MS_PER_CONFLICT_ATTEMPT` (20
  minutes) — the drain's own constants, imported rather than restated.
- **A clamp.** The grant handed down in `SyncBranchOptions.agentTimeoutSeconds`
  is never more than that budget, so an agent that runs to its full grant still
  has room to conclude. Gating on the _configured_ `claudeTimeout` instead would
  refuse the rung on every cycle whose remaining budget is shorter than an hour
  — almost all of them — and silently disable the ladder's last rung while
  making every conflict `not-charged`, so the budget would never be spent by a
  conflict nobody had judged. A deferral is not counted toward the refusal
  ceiling (Issues #4328, #4517), so the branch waits for a cycle with the runway
  instead; the gate was still the wrong place to decide it.

The rung used to be latched: the first branch to hold it spent the cycle's one
grant, and every other conflicting branch that cycle was refused a rung the
budget could still have covered (Issue #1778). Issue #2309 removed the latch.
`grantAgentRun` is asked **per branch**, reading the deadline that is actually
left, so a second conflicting branch is refused only when the floor above says
the cycle can no longer cover a run — and a deferred branch still concludes
`agent deferred: cycle budget`, which is neither counted nor charged: it waits
for a cycle with the runway (Issue #4517). Priority 1.72 is declared
`agentBacked` (like the drain's own handler) so the handler that spawns that
agent gets the cycle-deadline watchdog rather than the flat 600-second one.

**Longest behind first** (Issue #2309). Because the cycle's budget is spent in
branch order, the order matters: before a repository's branches are synced, each
one's behind count is measured against the default tip the pass just fetched
(one `git rev-list --count origin/<milestone>..origin/<default>`, the same
measurement `milestone_presync.ts` makes) and they are synced behind-count
descending. A branch the ledger already records against this tip is level by
construction and is not measured at all, so an idle cycle pays nothing for an
order it will not use. A branch whose count cannot be read sorts as level and is
still synced, only later in the pass — ordering must never be the reason a
branch is not synced — and a branch that is genuinely level still takes today's
cheap path through the cadence guard. The cross-repo cursor (Issue #2215) and
the per-repo lease (Issue #2030) are unchanged: the order is decided **within**
each repository's pass, which is where the fetch and the lease already are.

**A running attempt says so** (Issue #2309). When the rung is genuinely entered
— not merely offered — the sweep logs one line and posts one comment on the
milestone's escalation target naming the host and the ISO time the attempt
opened. It is keyed on the ledger's `attemptOpenedAt` and recorded as
`announcedAttemptAt`, so one opened attempt is announced exactly once, and a
merge the deterministic rules settle announces nothing. Like every other post
this sweep makes, it is a record: nothing is reopened, labelled or asked of
anyone.

**A branch past its budget is not merged again.** It is the roll-back's, so the
pre-merge guard skips it with `the conflict budget is spent` rather than
charging a third attempt and re-entering the hand-off every cycle. For a branch
with no open PR, the skip site also runs the hand-off (Issue #4328), unless a
roll-back that could not merge is already waiting for the default tip.

##### Sync before new work — the child run's own pre-cut sync

The periodic sweep is not the only thing that merges the default branch down. A
**milestone child run** does it too, before it cuts its issue branch
([milestone_presync.ts](../worker/deno/lib/milestone_presync.ts), Issue #1780):
a child cut from a branch that is 5 commits behind carries that drift into its
PR, and the drift is then resolved once per child instead of once per branch.

The setup phase (`setup_branch_phase.ts`) runs it immediately after
`ensureMilestoneBranchExists`, and the ordinary path costs one
`git rev-list --count origin/<milestone>..origin/<default>`: a branch already
level touches neither git nor the ledger. A branch that **is** behind gets one
attempt, and it is the ladder's own attempt — the same conflict budget, the same
`conflictAttemptDue` pacing, the same `judgeSyncFailure` verdict, so a child run
and the sweep can never disagree about what a branch has spent. Three
consequences are worth naming:

- **The merge runs in the shared `${WORK_DIR}/<repo>` clone**, the one the sweep
  uses — never in the lane's worktree. A worktree parked on the milestone branch
  is a branch git then refuses to every other lane and to the sweep itself. That
  clone is shared scratch, and the merge opens with `reset --hard` +
  `clean -fd`, so pre-cut syncs are **serialised per repository inside the
  process**: since Issue #923 two lanes can hold one repository, and two
  overlapping merges would reset the tree under each other. The periodic sweep's
  own merge in that clone stays outside the chain, exactly as it was before.
- **A landed merge that conflicted is still reported.** The resolution favoured
  a side nobody chose, so the child run calls the sweep's own
  `escalateSyncConflict` — once per conflicting default-branch commit, recorded
  in the ledger's `conflictEscalatedSha` so neither pass repeats it — and names
  the conflicting files in the log whether or not a reporter is wired.
- **A landed sync concludes through the sweep's `recordSuccess`**, not a second
  transition of its own: the budget is refilled, the open marker is dropped, and
  the failure streak ends with its escalation flags, so the sweep cannot later
  escalate a branch this run already brought level.
- **The agent rung is granted** (bounded by `grantAgentRun` against the run's
  own deadline, exactly as the sweep bounds it). Only an attempt that climbed
  the whole ladder may charge the branch's budget, and spending the **second**
  charge is what paces every other slot off the milestone.
- **A base nobody could measure is never cut from.** An unreadable behind-count
  defers rather than proceeding, and an unwritable ledger says so loudly and
  still merges — what is lost is the pacing, not the branch. The default tip is
  read **before** the count, because reading it is what fetches it: counting
  against a stale `origin/<default>` would answer "level" for a branch that is
  behind, which is the very defect this gate exists to stop. A count that fails
  on git's `ignoring broken ref refs/remotes/origin/<branch>` warning is
  repaired once — the named ref is deleted and re-fetched, one log line names
  it, and the count is retried once — and still failing falls into the same
  deferral, never the setup phase's `clone_corrupt` ladder: this is a narrower,
  local repair of the one ref the count just met, not the full
  sweep-then-re-clone rung `createFeatureBranchFromBase` climbs (Issue #2884).
  The PR comment then says how far behind the branch is "could not be measured"
  and quotes git's reason, rather than claiming the branch is still behind
  (Issue #2824). The longest-behind-first sweep
  ([milestone_behind_count.ts](../worker/deno/lib/milestone_behind_count.ts))
  fetches the milestone's own tracking ref before it counts, and a broken
  `origin/<default>` fails that fetch first
  (`fatal: bad object
  refs/remotes/origin/<default>`). A failed fetch
  therefore still runs the repairing count; when it repairs a ref, the fetch is
  run again before the branch is counted, and when it repairs nothing the fetch
  failure stands.
- **Only a charged failure spends the budget.** A conflict every granted rung
  left undecided is charged, and so is a merge-gate refusal of a clean merge
  whose repository check genuinely failed (Issues #4304, #4847: it is a conflict
  git could not see, answered by the same roll-back and `merge-fallback` flag);
  a merge gate that could not verify the tree at all (a timeout, a check that
  could not run, an unreadable tree, a host rustc too old) is not charged, but
  is bounded like a repeated resolution refusal; a ruleset-refused push or any
  other `not-charged` verdict is not — charging the branch for a fault that is
  not its own is what Issues #1772 and #1778 removed. The one exception is a
  gate refusal of the resolution that has repeated `MILESTONE_REFUSAL_CEILING`
  cycles in a row, which is charged on the next refusal (Issues #4328, #4517).
  Those deferrals are bounded by the per-issue expected-skip cooldown instead:
  one bounce per issue, then the issue is in cooldown. A cycle-budget deferral
  (`agent deferred: cycle budget`) is neither charged nor counted toward that
  ceiling (Issue #4517).

When the branch cannot be brought level the run **defers**: it exits before any
implementation agent is spent, with reason
`deferred: milestone behind default branch` and `expectedSkip`, so the issue
keeps its pickup label, nothing is tracked against it, no `needs-human` is
applied and no `Depends on` line is written. The only comment is the ordinary
claim-release comment, which states the reason.

The loop guard is the other half. `findNextIssue` reads
`milestone_sync_failures.json` once per scan — a local file, no API call — and
`find_oldest_issue.ts` skips **every tier's** candidates in a milestone whose
ledger entry either has an attempt **open on this host** or has **spent its
conflict budget** (Issue #2305), logging
`skipped: milestone behind default branch (<reason>)` and recording the
`milestone-behind` skip reason. Without it a paced milestone was claimed,
deferred and commented on again on every scan cycle. The idle-decision census
reads the same ledger through the same `milestonePacedUntil` and counts a paced
milestone's issues as `run_local_hold` rather than claimable (Issue #3464), so a
persistently paced milestone no longer raises a false `inversion_signal`. The
idle-detect audit and the idle-task filer's fleet-wide startable-work gate read
it through the shared `loadIdleDetectionHold` (Issue #3587), so a paced
milestone no longer fires `ALERT mis_classification` and no longer holds
idle-task filing back across the fleet. The filer's per-repo busy check
(`isRepoBusyForIdleTask`) does not take that hold, so it still counts a paced
issue as unblocked and blocks filing into the paced repo itself as
`approved_work_in_flight`. A branch with one charged failure and an attempt
still in hand is _not_ paced: its children may be claimed, and the next child
run's own pre-cut sync is what tries again.

```mermaid
flowchart TD
    A["child run claims a<br/>milestone issue"] --> B["ensureMilestoneBranchExists"]
    B --> C{"rev-list --count<br/>milestone..origin/default"}
    C -- "0" --> D["cut the issue branch<br/>from origin/&lt;milestone&gt;"]
    C -- "unreadable" --> X
    C -- "> 0" --> E{"ledger: attempt due?<br/>budget left?"}
    E -- "no" --> X["early exit<br/>deferred: milestone behind<br/>default branch"]
    E -- "yes" --> F["open attempt, merge default down<br/>(ladder + agent rung)"]
    F -- "landed" --> G["reset budget,<br/>record tip"] --> D
    F -- "conflict unresolved" --> H["charge 1 attempt<br/>(3 spends the budget)"] --> X
    X --> Y["selector skips the milestone's issues<br/>while an attempt is open<br/>or the budget is spent"]
    style D fill:#2d6a4f,stroke:#1b4332,color:#fff
    style X fill:#9d4e15,stroke:#6b3410,color:#fff
```

#### 🔙 Rolling a stuck milestone branch back

A branch that has spent that budget is **rolled back**, not escalated and not
restarted from the default-branch tip — restarting is dramatic, and a human who
wrote none of the code cannot untangle the merge either. The one exception is
the rebuild rung (Issue #4328): once a roll-back has already been spent on the
branch, a spent budget is first rebuilt from the base tip with its merged
sub-PRs replayed; a rebuild that fails, or has no git runner to run in, falls
through to the roll-back.
[milestone_rollback.ts](../worker/deno/lib/milestone_rollback.ts) reverts the
merged child PRs that touch the conflicting files, newest first, until
`git merge origin/<default>` succeeds (Issue #1771). Only those children then
have to be redone; every other child stays on the branch.

`planRollback` is pure and decides _what_ is undone. It keeps the candidates
touching a conflicting path, orders them newest first — the newest sits closest
to the tip, so undoing it is the revert least likely to conflict — and never
plans four kinds of candidate: a `sync/milestone-*` PR (that PR _is_ the default
branch arriving), one already reverted (by a `Revert child PR #N` commit on the
branch, or the ledger's list), one with no merge commit to hand `git revert`,
and one touching none of the conflicting paths.

`executeRollback` does it, against these two boundaries:

- **History is kept and no push is forced.** Every undo is a `git revert` commit
  — `-m 1` for a two-parent merge, though a child PR into a milestone
  squash-merges, so most reverts are single-parent — named
  `Revert child PR #N "<title>" — milestone roll-back (Issue #1730)` so a later
  roll-back can see it. The push is an ordinary fast-forward of the milestone
  branch, and a push a `milestone/**` ruleset refuses lands through the sync PR
  of Issue #589 instead. That sync-branch push uses `--force-with-lease`. If it
  is rejected with `stale info` (another actor moved the branch), it is
  refetched and retried once. A retry that lands is logged as a stale-info
  retry, and a second rejection is reported as a race rather than as a
  repository rule refusing the roll-back (Issue #2613).
- **Nothing half-done is published.** The pre-roll-back SHA is recorded first. A
  revert that conflicts, or a plan that runs out with the merge still
  conflicting, ends at `git reset --hard <pre-roll-back SHA>` with nothing
  pushed, and the result says which: `revert conflicted on #N` or
  `nothing left to revert`. The default branch is never written to.
- **A merged tree is still only a merged tree.** A conflict-free merge says both
  sides were internally consistent, not that reverting a child other children
  call left something that works (Issue #974), so the caller's own `verify` seam
  decides before the push, and a refused tree is reset away like any other
  failure. A roll-back run without one logs `UNGATED:` rather than let an
  unchecked push read like a checked one.
- **Nothing unreadable is read as nothing.** An unparseable `gh` listing, a `gh`
  call that failed, an unreadable `diff-tree`, `rev-list` or `log`, and a merge
  that failed with _no_ conflicted files all fail the roll-back with the cause
  named. Each would otherwise plan an empty roll-back and report
  `nothing left to revert` with every child still in place.

A `merged: false` result is logged `WARNING` with its reason, and one notice
lands on the parent planning issue (reopened if closed) else the oldest open
child (Issue #1781). Since Issue #2311 that notice carries **no** `needs-human`
label and asks for nothing: it names the `merge-fallback` flag the fallback
filed, says the branch is tried again once the default branch moves, and files
no issue of its own. A destination of `none` is one log line. The notice cannot
repeat every cycle because the spent budget keeps the branch out of the sync
until `fallbackDefaultSha` is overtaken.

On `merged: true`
[milestone_rollback_requeue.ts](../worker/deno/lib/milestone_rollback_requeue.ts)
is the GitHub half: each reverted child's issue is resolved from the branch
shape (`extractIssueFromBranch`) or the PR body's closing keywords, the
roll-back marker is posted, a closed issue is reopened, `idle-task` is
re-applied when that is what it carried, `work-on` is stripped and listed for a
trusted re-label, every open PR of that issue and any open milestone summary PR
is closed with a comment naming the revert, and exactly one notice — no
`needs-human` — names the `merge-fallback` flag, the reverted PRs, the reopened
issues, the running roll-back count and the checklist. Untouched children stay
closed. Self-heal events `rolled_back` / `rollback_failed` record each outcome,
and `fallback_flagged` carries the flag's issue number (Issue #2311) — a
`sync_failed` with a roll-back and no `fallback_flagged` beside it means the
record was never written. A rebuild (Issue #4328) emits `rebuilt` on success or
`rebuild_failed` when it fails, and files no flag.

```mermaid
flowchart TD
    C[conflicting files] --> L[merged child PRs touching them, newest first]
    L --> R{revert next}
    R --> M{merge default clean?}
    M -->|yes| P[commit + push / sync PR]
    P --> Q["Reopen reverted children,<br/>close their PRs, one notice"]
    M -->|no| R
    R -->|none left| X[reset to pre-roll-back SHA]
    X --> E["Escalate once with needs-human<br/>on an issue that already exists"]
```

### 🩹 Milestone branch self-heal

A milestone can gain open children **after** its summary PR merged and
`delete_branch_on_merge` destroyed the milestone branch — milestone 53 gained
nine children nine minutes after its branch was deleted, leaving 21 open
children with no branch to work on.
[milestone_branch_self_heal.ts](../worker/deno/lib/milestone_branch_self_heal.ts)
runs on the same maintenance cycle as the periodic sync (immediately before it)
and repairs both halves of that state:

1. an **open** milestone with at least one open child and no branch on the
   remote has its branch recreated from the default branch via
   `ensureMilestoneBranchExists`; and
2. an open child PR still based on the default branch is retargeted at the
   milestone branch via `retargetPrToMilestone`, with one explanatory comment.

A PR is treated as a child of the milestone when it carries the milestone
itself, or when GitHub's own `closingIssuesReferences` links it to an open child
issue.

```mermaid
flowchart TD
    A[Open milestone] --> B{Open children?}
    B -- no --> Z[No action]
    B -- yes --> C{Branch on remote?}
    C -- yes --> E
    C -- no --> D[Recreate from default branch]
    D --> E{Child PR based on<br/>default branch?}
    E -- no --> Z
    E -- yes --> F{Retarget marker<br/>already on the PR?}
    F -- yes --> Z
    F -- no --> G[Retarget + explanatory comment]
```

**A repository that refuses the branch is reported once, not retried every cycle
(Issue #2007).** A milestone ruleset that enforces `required_status_checks` on
branch _creation_ refuses every push that would create the branch (`GH013`, the
Issue #3912 failure), identically on every cycle until an admin sets
`do_not_enforce_on_create` on that rule — the fleet account cannot write
rulesets. Setup now closes that gap from the other end (Issue #2067): the
`milestone/**` ruleset it _creates_ carries the flag, and the
`branch-protection-sync` step repairs an existing milestone-scoped ruleset that
lacks it, so the refusal clears on the next setup run rather than waiting for an
admin to find it. **The worker makes that same repair mid-run (Issue #2079)**:
setup is operator-run, and `stSoftwareAU/GRQ-FX-validation` kept its blocking
ruleset because nobody re-ran setup against it, so three fast setup failures
backed the repository off. The setup phase now meets the refusal, exempts the
ruleset from branch creation itself, and retries the push once; a refused repair
is never swallowed — the run still fails and the handoff names what was tried
and why it could not finish. The self-heal used to log the refusal and push
again every cycle for days (116 times on one host) and file nothing. It now
classifies the failure with `milestone_branch_rejection.ts`; a repository-level
refusal is said once with the remedy, one deduplicated diagnostic is filed in
the repository (marker `VIBE_MILESTONE_BRANCH_REFUSED:<repo>`, matched on marker
**and** fleet authorship, attested like every worker-filed diagnostic), and the
push is not repeated for the rest of the run. The next worker start tries once
more, which is how a fixed ruleset is noticed. A fault that is not
repository-level — a dropped connection — is retried on the next cycle exactly
as before.

Both halves are idempotent. The branch check is the remote itself, so the next
cycle is a no-op once the branch is back; the retarget is guarded by the
`<!-- vibe-coder:milestone-retarget -->` marker in the explanatory comment, so a
PR is retargeted **at most once** and a human who points it back at the default
branch is never overruled. Closed milestones and milestones with zero open
children are never touched, so a finished milestone's branch is not resurrected
on every scan cycle. Merged PRs are never touched, and PRs auto-closed by a past
branch deletion are not reopened.

#### The refusal is never recorded against the issue (Issue #2220)

A repo-level branch refusal is a fact about the **repository**, so it must not
be written onto the sub-issues that met it. Until #2220 it was: the refusal text
(`GH013`, `Repository rule violations`, `Failed to push milestone
branch`)
matched no pattern in `detectFailureCategory`, came out `unknown`, and `unknown`
is not an infrastructure category — so every setup refusal went straight up the
`failed-once` → `failed` ladder. On `stSoftwareAU/GRQ-FX-validation` sixteen
sub-issues took `failed-once` in under a minute each without touching a line of
code, six went on to `failed`, and when the ruleset was repaired nothing
released any of them.

Two changes close that:

- **`repo_config` is its own failure category.**
  `isRepoLevelMilestoneBranchRefusal` (`milestone_branch_rejection.ts`) requires
  _both_ a repo-level refusal signature _and_ a milestone branch in the message,
  so an ordinary protected-branch push refusal stays `push_failure` with its
  bounded infrastructure retry. `handleIssueFailure` short-circuits
  `repo_config` exactly as it does `scheduled_release`: it writes one
  **Automated Processing Paused (Repository Configuration)** comment and applies
  no label, leaving the issue claimable. In `coding_failure_ladder.ts` the class
  gets its own `record-only` disposition, so the failure earns the plain
  cooldown rather than the escalating 2 h → 6 h → 24 h one, so a
  repository-configuration refusal never waits out a ladder rung meant for a
  failure of the issue itself. It is deliberately **not** `transient`: a
  transient decision returns before `handleIssueFailure` is reached, and the
  main loop's only route into that call is `planCodingFailure`'s `applyLadder`,
  so a transient refusal would have left every sibling issue with no written
  record at all. The disposition withholds the label and the cooldown; the
  comment is still written.
- **The run that opens the branch releases the backlog.** Once
  `ensureMilestoneBranchExists` succeeds — including via the #2079 in-run repair
  — `releaseMilestoneBranchRefusalLabels`
  (`milestone_branch_refusal_release.ts`) lists the milestone's open
  `failed-once` / `failed` issues, reads each one's **most recent** failure
  record, and removes the labels only where `detectFailureCategory` calls that
  record `repo_config`. Judging it by the category, not by a bare refusal
  pattern, means the whole precedence order applies: a quality-gate record that
  merely _quotes_ the branch and the ruleset's words is `quality_check` and
  keeps its label. Every heading a fleet path writes when it applies
  `failed-once` / `failed` counts as a failure record — the shared
  `FAILURE_RECORD_HEADING_PATTERN` in `issue_sweep_parse.ts`, which also covers
  **Claim Churn Detected**, **Question Answering Failed** and **Automatic
  Escalation to Planning Mode** — so a newer one of those stops the scan and
  keeps the labels; only an Automated Processing Failed / Paused or Milestone
  branch unavailable record can be the refusal (Issue #2943). Both success paths
  call it — the setup phase, and the per-cycle `selfHealMilestoneBranches` pass,
  which is the only one that reaches a milestone whose children **all** reached
  `failed`, since those are filtered out of label discovery and can never claim
  their way into setup. Only a comment a **fleet** account wrote counts as a
  failure record: a record is plain Markdown anyone able to comment could forge,
  and here a forged one would strip a genuine `failed` label. A comment is put
  to `selectFleetAuthoredComments` (`alert_dedup_authors.ts`) only after it
  matches a failure-record heading, so an ordinary comment is not logged as a
  forged marker (Issue #4357). An unresolvable fleet identity discards every
  record, which keeps the label. The sweep runs once per branch per process,
  releases that claim if a `gh` fault stopped it finishing, and returns every
  fault to the caller, which logs it — a half-run sweep is never reported as a
  clean one.

**A setup fault is released unlabelled too, by the same `planCodingFailure` seam
(Issue #2954).** A run that dies in the `setup` phase, or whose reason
`detectHostFault` recognises, is the host's fault or the repository's, never the
issue's, so `planCodingFailure` returns `applyLadder: false`: no `failed-once` /
`failed`, and no escalating cooldown. The issue is released unlabelled with the
release comment carrying the diagnosis. This only short-circuits a failure that
would otherwise step the ladder: a `repo_config` refusal that happens to fail in
`setup` keeps the `record-only` handling of the case above — its one Paused
comment, and still no label. The same `isSetupFault` check also makes the run
count towards the fast-failure repository back-off
(`repo_fast_failure_tracker.ts`), since a setup fault is exactly the kind of
failure that back-off exists to catch regardless of how long the run took to
die.

```mermaid
flowchart TD
    A[setup: ensure milestone branch] --> B{Refused?}
    B -- "repo-level (GH013)" --> C[category: repo_config]
    C --> D[Comment once<br/>NO failed-once / failed]
    D --> E[Issue stays claimable]
    B -- "per-issue fault" --> F[Existing ladder<br/>failed-once + escalating cooldown]
    B -- no --> G[Branch exists]
    G --> H[Sweep the milestone's<br/>failed-once / failed issues<br/>setup phase + self-heal pass]
    H --> I{Newest fleet-authored<br/>failure record<br/>is the refusal?}
    I -- yes --> J[Remove labels + comment]
    I -- no --> K[Leave the label alone]
    style C fill:#f4a261,stroke:#b5651d,color:#000
    style J fill:#2d6a4f,stroke:#1b4332,color:#fff
```

#### `clone_corrupt` is its own failure category

A broken ref or a corrupt object store in the host's **shared** clone (Issues
\#2880, #1093, #2884) is a fault of the host, not of the issue: an in-process
retry against the same damaged clone fails identically, and the same fault meets
every other issue claimed against that repository. Charging the issue's
`failed-once` / `failed` budget for it would park a healthy issue over
infrastructure it cannot fix.

`detectFailureCategory` (`failure_diagnosis.ts`) checks for the worker-authored
`CLONE_CORRUPT_MARKER` ("the host's shared clone of this repository is damaged")
before its generic patterns, so a setup-phase diagnosis always wins over any raw
git error text the same failure message happens to quote. A match comes out
`clone_corrupt` (display `clone-corrupt`), is `not_code_fixable`, and
`isInfrastructureFailure()` returns `false` for it — deliberately, for the same
reason `prompt_too_long` does: the setup phase already ran the sweep/re-clone
ladder once before giving up, so a further in-process retry can only burn a
claim on a fault no in-process attempt can clear. The run-outcome class is
`clone-corrupt`. No `failed-once` or `failed` label is ever applied for it, so
the fault never charges the issue's own retry budget. Nor is it handed to a
human (Issue #4298): the setup phase no longer applies `needs-human` when the
repair — the sweep/prune-fetch retry or the re-clone fallback from #1093 — did
not clear the fault. The issue stays claimable, and the next run takes the
once-per-run repair claim afresh and runs the ladder again. See
"`create_feature_branch_from_base()`" above and
[docs/workflows/README.md](workflows/README.md#per-lane-worktrees-issue-394) for
the sweep-then-re-clone repair ladder that produces this category.

#### Worker gate markers are one registry (Issue #3735)

Each failure reason that opens with a registered worker-written marker is one
entry in `WORKER_GATE_MARKERS` in `failure_diagnosis.ts`: the marker mapped to
its `FailureCategory`. `detectFailureCategory` and `detectHostFault`
(`host_fault.ts`) read the registry with `startsWith` on the message
(`workerGateCategoryOf`) before their free-text rules. `classifyRunFailure`
(`run_outcome_classifier.ts`) and `classifyCodingFailure`
(`coding_failure_ladder.ts`) instead first test the category they are given with
`isWorkerGateCategory`, which compares it with the registry's categories;
`classifyCodingFailure` and `shouldRetryInfrastructureFailure` retain a supplied
source category and call `detectFailureCategory` only for raw reasons.
`detectHostFault` also honours a declared source cause before reading the
message. The host-fault and milestone-refusal label-release sweeps skip any
posted failure comment that `isWorkerGateFailureRecord` recognises: one whose
head `**Category:**` line names a registered gate category's display as derived
from the registry. They separately preserve substantive `quality-failure`
records through `isSummaryOrQualityFailureRecord`, including verifier records
without a repository-quality Source line. `PRE_PUSH_LOOKUP_FAILED_MARKER` is
deliberately not registered: a failed git or remote lookup stays `push_failure`,
an infrastructure category. A new gate is one registry entry with its own
category, plus its hostile quotes in
`worker/deno/tests/worker_gate_markers_3735_test.ts`, which runs every entry
through every classifier for the raw reason, and checks the posted comment is a
worker gate record that neither label-release sweep releases.

`runBumpDeps` rejection reasons and thrown failures, and direct Cargo refresh
qualification reasons, use the registered `dependency_selection` category
(display `dependency-selection`). Cargo's reason retains the selection's
`exhausted` or `unknown` outcome and registry, resolver or scanner cause; quoted
tool text cannot turn it into a timeout or rate-limit category. This refusal
restores the optional graph through the bump phase; the saved graph still faces
the required quality gate. A refresh that cannot be rolled back (the script
committed its own changes, or `git restore` or `git clean` failed) makes
`workOnIssueBumpDeps` return a `dependency_selection` failure, and `workOnIssue`
stops before the quality gate. The quality-gate fallback's refusals to restore
the pre-audit HEAD, or to continue on a dirty tree, carry the same category, so
they are not retried in-process as infrastructure failures.

#### `summary_incomplete` is its own failure category (Issue #3431)

When the completion phase's PR-summary gates refuse a run, the refusal text
quotes the agent's own summary. That quotation once held a Rust path,
`AppError::EvaluationSummaryUnavailable`, which the catch-all `Error:` rule of
`detectFailureCategory` read as an error line: the run came out
`internal_error`, was classified a `worker-crash`, and a false diagnostic issue
was auto-filed. Two changes close this. `reportSummaryRuleBlock` now opens the
failure reason with the worker-authored `SUMMARY_RULE_GATE_MARKER` ("the PR
summary did not pass the worker's completion gates"), which the detector maps to
`summary_incomplete` (display `summary-incomplete`) with `startsWith`, as the
first rule (ahead of the scheduled-release, killed, timeout, rate-limit and
interrupted rules), so a quoted "Released on schedule:", "timeout", "SIGTERM",
"rate limit" or `TypeError:` in the agent's summary cannot give the refusal a
worse category; `classifyRunFailure` likewise answers `summary_incomplete`
first, so a quoted `ENOSPC` is not read as `disk-full`. A timeout or kill
message that merely quotes the marker later does not start with it and keeps its
own category. The catch-all is also now `/Error:(?!:)/`, so a `::` path such as
`AppError::X` is not an `Error:` line. `summary_incomplete` is
`not_code_fixable` (class `agent-outcome`), is not infrastructure, and follows
the normal retry and `failed-once` rules: `classifyCodingFailure` returns a
`ladder` decision with cooldown kind `non_transient` for it before any free-text
check, and `detectHostFault` returns `null` for a marked reason, so in the run
itself a quoted "at the cycle deadline", "timeout", `ENOSPC` or
`Failed to clone` does not count the run as a timeout or a host fault. The
label-release sweeps read the posted comment instead, which buries the marker,
so they need the check below. The posted failure comment embeds the reason under
a heading, so the marker no longer opens the body; the host-fault and
milestone-refusal label-release sweeps, which re-classify posted bodies,
therefore skip a record whose worker-written `**Category:**` line at the head of
the comment names a registered gate category or `quality-failure`
(`isWorkerGateFailureRecord` and `isSummaryOrQualityFailureRecord` in
`failure_diagnosis.ts`). A quoted `ignoring broken ref` or milestone `GH013`
rejection in a refused summary, gate or substantive verifier finding cannot
strip `failed-once` or `failed`. Quality findings retain their category without
a `quality gate` Source line: that line is reserved for actual repository
output.

#### `security_fix_gate` is its own failure category (Issue #3454)

The security-fix gate's refusal reason quotes agent-authored test declarations
(scrubbed, code-fenced, via `formatMatchedTestDeclarations`). A declaration such
as
`Deno.test("rejects a forged token with TypeError: invalid signature after
timeout", ...)`
was read by the catch-all `Error:` rule as `internal_error`, classed
`worker-crash` / `code_fixable`, and a false diagnostic issue was auto-filed; a
quoted "timeout", "SIGTERM" or "rate limit" gave `timeout`, `killed` or
`rate_limit`. The shared mechanism is the one described under
"`summary_incomplete` is its own failure category" above, with
`SECURITY_FIX_GATE_MARKER` ("the security fix did not pass the worker's
security-fix gate") opening only the run-ending reason: the twice-blocked report
from the in-run retry (`reportBlock` in `security_fix_gate_retry.ts` with
`countsAsBlockedRun` true). The completion phase's first-block reason
(`completion_phase.ts`) stays unmarked, because `recoverFromSecurityGateBlock`
always replaces it, so it never ends a run. `detectFailureCategory` matches it
with `startsWith` from the `WORKER_GATE_MARKERS` registry, giving
`security_fix_gate` (display `security-fix-gate`), which is `not_code_fixable`
(class `agent-outcome`), not infrastructure, and follows the normal retry and
`failed-once` rules. `classifyCodingFailure` returns a `ladder` decision with
cooldown `non_transient` for it, `classifyRunFailure` answers it before the
free-text rules, and `detectHostFault` returns `null` for a marked reason. A
message that merely quotes the marker later keeps its own category. A retry that
could not be launched at all (a rate limit, a failed spawn) is deliberately not
marked: that is a real launch fault and its own error text must still be
classified. The posted issue comment is unchanged. The host-fault and
milestone-refusal label-release sweeps also skip the separate failure record
that `markIssueAsFailedOnce` posts for the marked reason, because its head
`**Category:** \`security-fix-gate\``line names a registered gate category (`isWorkerGateFailureRecord`), so a quoted test declaration cannot strip`failed-once`or`failed`.

#### An unavailable external-orchestration provider is `provider-unavailable`, not `worker-crash` (Issue #4508)

`preflightRole` throws
`external orchestration: <provider> unavailable (<reason>)` when the provider's
subscription is exhausted or its login rejected; recorded as `internal_error` it
was classed `worker-crash` / `code_fixable` and auto-filed (#4508).
`classifyRunFailure` now reads the phrase from the worker's own words (not
quoted agent output) on an `internal_error` and answers class
`provider-unavailable`, `not_code_fixable`, so it is never auto-filed. The
category stays `internal_error`, so `classifyCodingFailure` still returns the
flat transient decision and the issue takes no `failed-once` mark. The other
preflight refusals (CLI not runnable, fixed-price subscription, metered
credentials) are not covered and stay `worker-crash`.

#### A Codex safety refusal is a task failure, not a credential refusal or `worker-crash` (Issue #5506)

Codex refuses content it flags as a cybersecurity risk with an `error` /
`turn.failed` event reading "This content was flagged for possible cybersecurity
risk … If you're doing authorized security work …". `classifyCodexFailure`
(`worker/deno/lib/codex_output_adapter.ts`) matched "authorized" against its
authentication pattern, so the run was read as a rejected credential ("Codex
refused the credential"). That records an automatic provider outage, and the
execute phase's `internal_error` reason was classed `worker-crash` and
auto-filed. The adapter now checks the safety-flag text
(`content was flagged for possible … risk`) before the authentication match and
returns `task-failure` with the headline
`Codex refused the content as a safety
risk` (`CODEX_SAFETY_REFUSAL_HEADLINE`).

On the orchestrated path (the one the #5456 run took), `toAgentCallResult`
(`worker/deno/lib/orchestration/issue_run_gate.ts`) maps that `task-failure` to
an `error` call. The orchestrator retries it, then ends the run with
`<role> call failed after N attempt(s): <adapter message>`. The execute phase
reason is therefore
`Claude execution failed: manager call failed after N attempt(s): Codex refused the content as a safety risk — evidence: …`.
`classifyRunFailure` answers class `agent-outcome`, `not_code_fixable`, for an
`internal_error` with this reason, so the refusal is never auto-filed. The match
(`CODEX_SAFETY_REFUSAL_RE` in `worker/deno/lib/run_outcome_classifier.ts`) is
anchored to the start of the worker's own words. The only text it allows before
the headline is the orchestrator's role and attempt-count prefix. The accepted
roles come from `TARGET_ROLES`, including `spec_reviewer`. The headline quoted
later in the message (or in agent output) does not trigger it. The category
stays `internal_error`. `worker/deno/tests/codex_safety_refusal_5506_test.ts`
drives the whole path. It takes the Codex adapter's real classification of the
refusal, runs it through the real `runOrchestratedIssueRun` and the execute
phase, and passes the resulting reason to `classifyRunFailure`.

#### An orchestrated issue run records every provider call's stats (Issue #4595)

`runOrchestratedIssueRun` (`worker/deno/lib/orchestration/issue_run_gate.ts`)
still returns one result: the last manager (review) call on `done`, or the
runner's timed-out call on a timed-out run. It now carries the stats of every
other provider call in `orchestrationCalls`: the plan and executor calls, in
call order, plus any earlier attempt of a retried call (from its
`invocationStats`). `recordClaudeRunStats` records each as its own
`state.claudeRunStats` entry before the returned result's, so the issue's
cost/model comment and the fleet figures from `measureIssuePhaseRun` (USD,
duration, models, degradation) cover the whole run rather than the review alone.
A run that is not orchestrated has no `orchestrationCalls`, so its records are
unchanged. The CodeGraph and Graft query tallies are not extended: they still
read the returned call only.

Earlier calls' recorded stats omit `refusals`: the safety-refusal policy still
reads only the returned call, preserving the existing execute-phase outcome.
Their original results are unchanged, and their tokens, models and durations
remain included in the cost/model comment and fleet figures.

#### `pre_push_gate` is its own failure category (PR #3716 review of Issue #3689)

The completion phase's pre-push gate (`gateBeforePush()` in
`completion_phase.ts`) blocks with `[PRE_PUSH_BLOCKED]` followed by the failing
check's output (cut to a head and tail, see "Two limits" below):
`cargo fmt --check` and `deno fmt --check` diff hunks, CI cargo clippy and
test-build diagnostics (Issue #4630), markdownlint `[Context: ...]` excerpts and
quoted pre-flight test names. That text is repository content, so a source
comment such as `// back off when the
exchange rate limit is hit` was read as a
rate limit: the run was released uncounted with no failure comment and
re-claimed every cycle, the loop that Issue 1949 removed. The shared mechanism
is the one described under "`summary_incomplete` is its own failure category"
above, with `PRE_PUSH_GATE_MARKER` ("the branch did not pass the worker's
pre-push gate") prefixed to the gate's message in `gateBeforePush()`, which
redacts and cuts that message first; an error that is not a
`PrePushGateBlockedError` is reported without the marker (see "Two limits"
below). `detectFailureCategory` matches it with `startsWith` from the
`WORKER_GATE_MARKERS` registry, giving `pre_push_gate` (display
`pre-push-gate`), which is `not_code_fixable` (class `agent-outcome`) and not
infrastructure, so `shouldRetryInfrastructureFailure` declines it.
`classifyCodingFailure` returns a `ladder` decision with cooldown
`non_transient`, `classifyRunFailure` answers it before the free-text rules and
`detectHostFault` returns `null`, so a block always gets one normal attempt and
a failure comment carrying the gate output. Before that classification applies,
a verdict block on the first block of a run gets one in-run recovery turn (Issue
\#4128): the agent session resumes once with the gate output in the prompt
(`worker/deno/lib/pre_push_gate_retry.ts`, timeout
`pre_push_retry_timeout_seconds`), the formatters and the same gate re-run, and
the push happens only if the gate passes. A second block in the same run,
including one after push recovery, gets no further turn and fails with this
category quoting the latest gate output. The catch-up gate before `gh pr create`
never offers a recovery turn, even on its first block, because new fixes must
pass the verifier and summary gates on a later run. An invocation error or
timeout of an earlier turn fails the run with the original gate output. The gate
is never bypassed. The label-release sweeps skip that comment too
(`isWorkerGateFailureRecord`). A message that merely quotes the marker later
keeps its own category. The final mile of `commitAndPushPending` (Step 1b)
returns the same unmarked `[PRE_PUSH_BLOCKED]` error to its PR-processor
callers, which log it and do not classify it as a coding-run failure.
`gateUnpushedCommits` cuts the gate output to the same 2,000 + 2,000 characters
before adding the `[PRE_PUSH_BLOCKED]` prefix and the
`Unpushed commits on <branch> were not pushed.` trailer, and the Step 1
pre-flight block is cut the same way, because the PR processors copy that error
into the "fixed locally but failed to push" comment, which GitHub refuses over
65,536 characters.

Two limits keep the failure comment postable and the blame accurate (PR #3716
review). First, the gate's output is redacted whole, then cut to its first 2,000
and last 2,000 characters: the head holds the `[PRE_PUSH_BLOCKED] ... command`
line that names the failing check, the tail the end of its output, and GitHub
refuses a comment body over 65,536 characters (a refusal `markIssueAsFailedOnce`
swallows). A command over 200 characters is named by the tokens before its first
file argument plus a file count (`deno task test:unit (412 files)`), not quoted
whole. The `deno test` check lists its failed tests (name and
`./<file>:<line>:<col>`, plus `(uncaught error)` module lines, at most 20)
between that line and Deno's output, so the head names each failing test (Issue
\#5113). Second, only a verdict on the branch's content carries the marker, a
`PrePushGateBlockedError` from `gateUnpushedCommits`: a check, a plan, an unsafe
base ref, or any other non-infrastructure error from `runPrePushGate` (such as
malformed hook input), which `gateUnpushedCommits` wraps in one. A git or remote
lookup that failed or timed out (a `describeUnpushedCommits` `ls-remote`, the
`git log` or `ls-files` call in `runPrePushGate`, a `rev-list` of the base
range) comes back as a `PrePushGateInfrastructureError` with no gate marker, and
`gateBeforePush()` reports it as `PRE_PUSH_LOOKUP_FAILED_MARKER` ("Git push
failed: the pre-push gate could not read the branch state") followed by the cut
git text. `detectFailureCategory` retains that prefix as a legacy adapter. New
results declare `push_failure` from the error kind, so the quoted git text
(`TIMEOUT: git rev-list ... timed out after 30s`, `Connection timed
out`) cannot
make it a `timeout`: it is the `push_failure` infrastructure category, retried
in-run, as the push path's own failures are (Issue #1550). With a `baseRef` the
gate reads no remote head at all, because the base range is local.

The existing failure results now require their source category. The completion
phase distinguishes the pre-push error kinds exhaustively and forwards that
category through infrastructure retry, the coding ladder and label handler. The
existing `RunFailureClassification` can be captured at a raw CLI boundary and
retained on the outcome; callback and filing consumers prefer that source
record. Summary-rule verdicts retain all simultaneous categories, and
existing-PR outcomes keep evidence and substantive finding diagnostics. Stop
provenance uses the existing runner fields on the outcome/callback, including
unknown/absent watchdog information. See the source-declared failure section of
the issue workflow for the contract.

### 🩹 Host-fault failure labels release themselves (Issue #2890)

The milestone-branch refusal release above frees a milestone's issues once a
repo-level fact clears; the same problem exists one level down, for a single
repository. When the failure that earned an issue `failed-once` or `failed` was
really the worker's host — a corrupt clone, a clone that could not be made, a
full disk, a container image that failed to build — the failure comment gains a
**Host fault:** line naming the kind and a final marker
(`<!-- vibe-host-fault kind="<kind>" -->`), detected by
[host_fault.ts](../worker/deno/lib/host_fault.ts). A quality-gate failure never
gains the Host fault line or marker, because its error output is the
repository's own test output, not host output (Issue #3445):

| Kind                     | Fault                                                                                                       |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `clone-corrupt`          | Broken ref, bad object, or unreadable object in the clone, or a corrupt `.git/config` or lost git directory |
| `clone-failed`           | The clone could not be created                                                                              |
| `disk-full`              | The host ran out of disk space                                                                              |
| `container-build-failed` | The issue's container image failed to build                                                                 |

`releaseHostFaultFailureLabels`
([host_fault_release.ts](../worker/deno/lib/host_fault_release.ts)) mirrors
`releaseMilestoneBranchRefusalLabels`: it runs once per repository per worker
process, triggered after the setup phase successfully creates a feature branch
in that repository — proof the clone is healthy again — and lists the
repository's open `failed-once` / `failed` issues. It reads only fleet-authored
failure records: the failure-record heading is applied first, then the same
`selectFleetAuthoredComments` filter, for the same forgery reason (Issue #4357),
and releases an issue only when **every** fleet failure record on it is a host
fault. A failure record is any comment headed by a fleet path that applies
`failed-once` or `failed`: "Automated Processing Failed" or "Paused", "Milestone
branch unavailable", "Claim Churn Detected", "Question Answering Failed" or
"Automatic Escalation to Planning Mode". Only an "Automated Processing Failed"
record can be a host fault: either it carries the marker, or — for failures made
before this change had no marker to write — its body matches the `clone-corrupt`
git broken-ref, bad-object, bad `.git/config` line, or "not in a git directory"
signature (Issue #2953). A quality-gate record (its head carries the
`**Source:** quality gate` line) is never one, even on that legacy body match
(Issue #3445). Any issue carrying even one non-host-fault record (an agent
failure, claim churn, an ordinary setup error such as an invalid base branch)
keeps its label. `failed` is released only when a host-fault "Second Attempt"
record, the run that applies it, explains it; otherwise the issue keeps both
labels. Errors are logged, never swallowed; a comment-read failure leaves the
label in place.

### 📊 Token usage tracking

[credit_tracker.ts](../worker/deno/lib/credit_tracker.ts) now logs token usage
alongside credit entries, providing detailed observability into Claude API
consumption per issue.

### 🎯 Phase-based model selection

The worker now selects Claude model tiers (Sonnet, Haiku) based on the current
processing phase. Lower-priority phases (spelling fixes, branch updates) use
cost-effective Haiku, while complex phases (implementation, PR feedback) use
Sonnet. Model tier assignments are configurable and audited.

### 🔧 Prompt structure optimisation for caching

Prompt templates are restructured to maximise Claude prompt caching
effectiveness by placing stable content (coding guidelines, repository context)
at the beginning and variable content (issue details) at the end.

### 🔑 SHA-based prompt compilation cache

A per-repository prompt compilation cache uses SHA-256 content hashing to avoid
recompiling unchanged prompt templates.
[prompt_hash.ts](../worker/deno/lib/prompt_hash.ts) computes content hashes, and
the cache is invalidated only when prompt content actually changes, reducing
redundant template processing.

### 📦 Batch API: considered and not wired

A Batch API client was built, but its live submission lifecycle was **never
wired into the run loop** and was removed as dead code; the remaining offline
helpers and the `batch-api` command were deleted in Issue #5855. The worker runs
on the Claude CLI exclusively and submits no work to the Batch API. The path was
rejected because a batch request has no tool loop (every phase is an agentic CLI
loop), the API needs a metered `ANTHROPIC_API_KEY`, billed per token on top of
the fixed-price subscriptions the worker routes to, and its up-to-24h turnaround
is incompatible with the bounded interactive run; see
[Model, Caching & Batching § Batch API](MODEL-AND-CACHING.md#batch-api) for the
full negative-result note.

### 📁 In-repo `.vibecoder.json` configuration removed

The in-repo `.vibecoder.json` mechanism was removed by — a config channel from
repo content into worker behaviour is an attack/steering surface. Per-repo
configuration is operator-side only, in `.config.json` `repo_config`. A leftover
file is ignored with one informative warning
([legacy_in_repo_config_warning.ts](../worker/deno/lib/legacy_in_repo_config_warning.ts)).

### 🔒 Distributed lock for PR branch updates

PR branch update operations now use a distributed lock to prevent concurrent
update attempts across multiple workers, avoiding race conditions and redundant
work.

### 🏥 Per-repository timeout tracking

[repo_failure_tracker.ts](../worker/deno/lib/repo_failure_tracker.ts) now tracks
per-repository timeouts separately from other failures, enabling more granular
failure management and deprioritisation.

### ⚡ Heartbeat and fault tolerance improvements

- **Heartbeat failure counting** — heartbeat failures are counted and tracked,
  with try-catch protection to prevent heartbeat errors from interrupting
  processing.
- **Structured fault tolerance event counters** — observability counters for
  fault tolerance events (retries, fallbacks, circuit breaker trips).
- **Periodic heartbeat in all processors** — all workflow processors now emit
  periodic heartbeats, preventing stuck-issue detection false positives.

### 🔁 Session resume

CLI-level session continuity across multi-phase issue processing using
`--session-id` and `--resume` flags. On by default since Issue #2339.
[session_resume.ts](../worker/deno/lib/session_resume.ts) generates a
deterministic session ID from the repository name, issue number, and timestamp,
then builds the appropriate CLI flags for each phase:

- **First phase** — passes `--session-id <id>` to establish a new session.
- **Subsequent phases** — adds `--resume` so Claude continues from the previous
  conversation.
- **Phase counting** — `recordPhaseCompletion()` increments the phase counter so
  the flag builder knows whether to include `--resume`.

This complements the per-repository `.claude/` directory persistence by enabling
conversation-level continuity within a single issue's lifecycle — and, for the
implementation and planning runs that join a **stream**
([stream_session.ts](../worker/deno/lib/stream_session.ts)), across the
successive issues of that stream. The stream model is documented in
[CONFIGURATION.md § Session Resume](CONFIGURATION.md#-session-resume).

### 🗜️ Session compaction

Progressive three-tier compaction keeps the per-repo session store
(`.claude-sessions/`) within the configured size and age limits.
[session_compaction.ts](../worker/deno/lib/session_compaction.ts) is triggered
before session restore in
[git_operations.ts](../worker/deno/commands/git_operations.ts) and escalates
automatically until the directory is under `maxSessionSizeBytes` (default 50
MB):

| Tier         | Action                                                                                             |
| ------------ | -------------------------------------------------------------------------------------------------- |
| **Soft**     | Removes cache directories (`tmp/`, `cache/`, `.cache/`, `.tmp/`, `tool-outputs/`, `intermediate/`) |
| **Moderate** | Soft + removes oldest files first + trims by size                                                  |
| **Hard**     | Deletes the entire session directory                                                               |

Additional behaviours:

- **Age-based expiry** — sessions older than `maxSessionAgeDays` (default 7
  days, checked via newest file mtime) are removed entirely.
- **Empty directory cleanup** — recursively removes empty directories bottom-up
  after compaction.
- **Bulk compaction** — `compactAllSessions()` applies age and size limits
  across the entire session store hierarchy (`owner/repo/work-stream/`).

### 📊 Context window budget monitoring

[context_budget.ts](../worker/deno/lib/context_budget.ts) estimates prompt token
usage across components (system prompt, dynamic context, issue content) and
compares the total against the model's context window (1M tokens for
Opus/Sonnet/Haiku — Haiku 5.5, Issue #3400 — or 200k for a Haiku 4.x id such as
`claude-haiku-4-5`):

- **Heuristic estimation** — `estimateComponentTokens()` approximates token
  count as `Math.floor(text.length / 4)`.
- **Threshold warnings** — `checkContextBudget()` emits a warning at 50%
  utilisation and an error at 80% (both configurable via
  `contextBudgetWarningPercent` / `contextBudgetErrorPercent` in
  [config_defaults.ts](../worker/deno/lib/config_defaults.ts)).
- **Hard ceiling** — at or above `contextBudgetBlockPercent` (default 95%, `0`
  disables) `checkContextBudget()` returns `ok: false` with a `blockReason`.
  Both execution phases honour it: the phase stops **before** the billed Claude
  invocation. Without it a non-converging issue was bounded only by wall-clock
  while `loop.sh` restarted the worker forever. It never hands the issue to a
  human (Issue #4298): the phase rebuilds the prompt with the comment and CI-log
  history trimmed and checks again, and a prompt that still does not fit goes to
  planning through `handOffOversizedIssueToPlanning`, the `vibe-needs-planning`
  hand-off. When planning cannot take it, the run fails and the issue is
  retried. `context_budget_guard.ts` holds the shared component breakdown and
  the planning hand-off used by both phases.
- **Human-readable breakdown** — `formatBudgetBreakdown()` produces a summary
  such as
  `"Context budget: system=12,450 dynamic=3,200 issue=1,800 total=17,450/200,000 (8.7%)"`,
  prefixed `Context budget BLOCKED:` when the ceiling fired.
- **Daily budget logging** — `logContextBudget()` appends JSON-line entries to a
  daily log file (`.context_budget_YYYY-MM-DD.json`), and
  `aggregateBudgetStats()` computes average/max tokens, usage percentages, and
  warning/error counts for integration with the daily credit summary.

### 🔊 Verbosity configuration

Four verbosity levels control Claude's response style, reducing token usage
where detail adds nothing. [verbosity.ts](../worker/deno/lib/verbosity.ts)
resolves the effective level and returns instruction text injected into prompts.

Each level is stated as the output shape to produce, not as a prohibition, and
every level emits a `## Response Verbosity` block:

| Level        | Behaviour                                            |
| ------------ | ---------------------------------------------------- |
| **minimal**  | One sentence naming the change; that is the response |
| **concise**  | 2–3 sentences: what changed and why                  |
| **standard** | End-of-run summary; no running commentary            |
| **verbose**  | Standard summary plus the genuinely close decisions  |

Levels are configured, never derived from the phase (Issue #798): the per-phase
default map that used to sit in the chain reached no rendered prompt, because
`resolveVerbosity()` has one non-test call site — the `issue` phase in
[execute_claude_phase.ts](../worker/deno/lib/execute_claude_phase.ts) — and no
other prompt builder is passed a level. It was deleted rather than threaded
through.

`resolveVerbosity()` resolution chain (used by the `issue` phase):

1. **Per-repo override** — set via the `verbosity` field in `.config.json`
   `repo_config` (highest priority).
2. **Hard-coded default** — `DEFAULT_VERBOSITY` (`"standard"`). Note this tier
   does not read the global `.config.json` `verbosity`.

The `grill_me` and `quorum` rounds bypass that chain and render the global
`.config.json` `verbosity` directly via `buildVerbosityBlock()`. Every other
phase renders `standard`.

### 📅 April 2026 additions

The following features and changes have landed since the previous addendum. Each
links to its issue for the full rationale.

- **`top-priority` label tier:** Added a new highest-priority configured label
  that supersedes `help wanted`, `claude`, and `work-on`. Documented in
  [USAGE.md](USAGE.md), [CONFIGURATION.md](CONFIGURATION.md) and
  [workflows/issue-processing.md](workflows/issue-processing.md). Also added to
  `DEFAULT_ISSUE_LABELS` and `RESERVED_LABELS` so the worker never self-applies
  it.
- **`low-priority` label tier:** Fallback tier (priority 2.5) consulted only
  when no eligible higher-tier candidate exists in any scanned repo.
  Standardised across discovery and label-sync.
- **Issue selection priority order docs:** Canonical order is now `top-priority`
  > `work-on` > `low-priority` > `idle-task`. retired the legacy `help wanted`
  > and `claude` discovery labels; only `idle-task` is self-appliable by the
  > Vibe Coder. Selection-reasoning diagnostic added for blocked top-priority
  > issues.
- **`grill-me` workflow:** Refines under-specified issues by asking
  multiple-choice questions one round at a time. Developer-driven label
  transition, task-list checkbox question choices, cross-issue consistency
  check, and `needs-human` after Round N. Prompt versions v2–v5; documented in
  [workflows/grill-me.md](workflows/grill-me.md).
- **`ci_fix` v4 + failure classifier:** New `ci_failure_classifier.ts` library
  categorises failures (test, build, lint, infrastructure, transient). The v4
  prompt and the no-change reply path are classifier-aware, replacing the old
  generic "transient or infrastructure" fallback.
- **`bump-deps` phase + supply-chain hardening:** New phase bumps dependencies
  and runs the per-tool audit gate before the substantive change is built.
  Quarantine is split by ecosystem so the two mechanisms never overlap. **Deno
  deps (JSR / `deno.land/x`)** use Deno's **native** `deno.json`
  `minimumDependencyAge` (canonical object form from:
  `{ "age": "P1D", "exclude": ["jsr:@stsoftware/*",
  "npm:@stsoftware/*"] }`)
  plus `deno update` / `deno outdated --minimum-dependency-age` — external Deno
  deps wait the **24h** (`P1D`) floor, internal `stSoftwareAU` deps update at
  **0h**; `renovate.json` disables Renovate's `deno` manager so it never
  double-gates them. **npm / cargo / GitHub Actions** keep the existing 24h
  quarantine via Renovate's `minimumReleaseAge` and `VIBE_BUMP_QUARANTINE_HOURS`
  (numbers unchanged; for `bump-deps.sh` the longest age a repo configures —
  `minimumDependencyAge` in root `deno.json` (else `deno.jsonc`), the first
  Renovate config's longest `minimumReleaseAge` (including scoped rules), or
  `pnpm-workspace.yaml` `minimumReleaseAge` — raises that window and never
  lowers it, Issue #5751), and GitHub Actions are pinned to commit SHAs. Before
  an optional refresh, pending deliberate edits are checkpointed in their own
  commit. A rejected refresh restores that graph; unknown registry ages refuse
  optional changes. A quality failure first tries reverting the optional bump
  and running the same gate, before paying for a repair, when the tree is
  verified clean; otherwise no revert is attempted, and a recheck that dirties
  the tree or a failed restore stops the run as a `dependency_selection` failure
  with no repair. Unrelated failures still follow the normal repair path; if the
  gate still fails after that repair, the bump is reverted once more and the
  repaired change ships without it (Issue #1613). The coding-guidelines prompt
  (`prompts/coding_guidelines/`) documents the bump pattern. The phase does
  **not** run on a milestone child run (Issue #1775): when
  `state.milestoneBranch` is set the script is never invoked,
  `state.bumpInfo.status` is `skipped_milestone_child`, and the PR body carries
  the reason — the default branch's own PRs bump and the every-cycle sync
  carries those bumps down, so bumping again in a child would rewrite the same
  lockfile lines and conflict with the sync. When the bump is `applied`, the PR
  body carries a
  `Dependency bump: applied by the worker's bump-deps.sh after
  the summary was written (<short sha>; <files>)`
  note; a resync carries it over, and an audit revert (`rejected_by_audit`)
  leaves it out (Issue #4570).
- **Quality gate additions:** `markdownlint-cli2`, `mermaid_validator`
  integration , and the `tail -f | head` foot-gun detector.
- **Standard workflow templates:** `workflow_setup` v2/v3 provisions Gitleaks,
  Semgrep SAST, private-repo-14 scorer hardening, Dependency Review and
  markdown-lint with commit-SHA-pinned actions.
- **Combined claim + heartbeat comment:** First claim and first heartbeat are
  merged into a single comment, reducing notification noise and saving a GitHub
  API call per issue.
- **Push gated on git state, not Claude stdout:** PR-feedback push decisions
  consult `git status`/`git log` instead of parsing Claude's textual output,
  eliminating "forgotten push" bugs.
- **`needs-human` after content modified post-approval:** When an issue's
  content changes after a human approval, the worker stops and adds
  `needs-human` instead of silently re-implementing.
- **Self-healing duplicate-PR race:** Recovery path detects when an external PR
  closed the issue and abandons the worker's branch cleanly.
- **Phase 0 merged-PR pre-flight:** Skips already-resolved issues without
  invoking Claude.
- **Worker quality-gate baseline-aware push (generalised in Issue #2604):**
  Pre-existing failures captured by the baseline are not blamed on the current
  change. The bypass reasons over every diffable check at once — mermaid,
  markdownlint and workflow hygiene (`baseline_gate.ts`; hygiene joined in Issue
  #1641) — so a pre-existing failure in an untouched artefact, or a
  `set -euo
  pipefail` / version-comment finding already on the repository's
  default branch, no longer forces a remediation loop, while a genuinely-new
  failure is never waved through. A failure in a **non-diffable** check that is
  red on the untouched tree ends the run as an expected skip instead (Issue
  #1852) — no health failure, no failure cooldown, and one tracker naming the
  red check.
- **Pre-flight rate-limit check at startup:** the worker driver aborts cleanly
  when GitHub rate-limit headroom is too low to complete a scan cycle.

---

## 📂 Source file index

### Shell entry points and orchestration

| Module              | Path                                                                              | Purpose                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Entry point         | [run.sh](../run.sh) / [run.ps1](../run.ps1)                                       | Cron/launchd/Task Scheduler entry — both launch the worker container from the same launch plan; container is the only run mode (Issue #4) |
| Worker driver       | [run_worker.ts](../worker/deno/lib/run_worker.ts)                                 | PID guard → bootstrap → housekeeping → `run-core` loop → cleanup                                                                          |
| Issue orchestration | [issue_worker.ts](../worker/deno/lib/issue_worker.ts)                             | Issue processing orchestration in Deno (the bash `worker/issue_worker.sh` was deleted in)                                                 |
| Repo diagnostics    | [worker/deno/commands/diagnose_repo.ts](../worker/deno/commands/diagnose_repo.ts) | Analyse why issues are blocked in a repo                                                                                                  |

### Shell orchestration scripts (`worker/shared/` — 2 remaining,)

After the Deno migration cleanup, only two thin wrapper scripts remain in
`worker/shared/`. All business logic has been migrated to Deno TypeScript.
Functions previously in deleted scripts were either inlined into their callers
or replaced by Deno commands.

| Module | Path | Purpose |
| ------ | ---- | ------- |

### Deno TypeScript modules (`worker/deno/lib/` — 132 modules)

All business logic lives here. Shell tooling invokes them directly with
`deno run worker/deno/mod.ts <command>`.

| Category                    | Module                                                                                                            | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Issue selection**         |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [issue_query.ts](../worker/deno/lib/issue_query.ts)                                                               | GitHub API queries for issue discovery                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
|                             | [issue_filter.ts](../worker/deno/lib/issue_filter.ts)                                                             | Issue filtering and sorting logic                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
|                             | [issue_priority.ts](../worker/deno/lib/issue_priority.ts)                                                         | Candidate ranking and priority selection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [issue_cache.ts](../worker/deno/lib/issue_cache.ts)                                                               | API response caching for issues and PRs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [issue_data.ts](../worker/deno/lib/issue_data.ts)                                                                 | Consolidated issue data fetching                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                             | [issue_finder.ts](../worker/deno/lib/issue_finder.ts)                                                             | Issue finder Deno logic                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [claim_issue.ts](../worker/deno/lib/claim_issue.ts)                                                               | Atomic claiming with tie-break                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [diagnose_issue.ts](../worker/deno/lib/diagnose_issue.ts)                                                         | Issue pickup diagnostics                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [issue_finder_logger.ts](../worker/deno/lib/issue_finder_logger.ts)                                               | Diagnostic logging for issue finder pipeline                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                             | [skip_reason_clearing.ts](../worker/deno/lib/skip_reason_clearing.ts)                                             | Total map declaring how each claim gate's refusal clears (`self` / `permanent` / `human`); the tier-suppression rule is derived from it                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [issue_lifecycle.ts](../worker/deno/lib/issue_lifecycle.ts)                                                       | Issue closure for merged PRs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                             | [label_manager.ts](../worker/deno/lib/label_manager.ts)                                                           | Label management and failure progression                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [issue_dependencies.ts](../worker/deno/lib/issue_dependencies.ts)                                                 | Dependency resolution and cycle detection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **PR management**           |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [pr_body.ts](../worker/deno/lib/pr_body.ts)                                                                       | PR body construction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
|                             | [pr_body_sync.ts](../worker/deno/lib/pr_body_sync.ts)                                                             | Rebuilds a PR body from its pr-summary file after a fix run when the summary differs from the digest recorded in the body (Issues #3089, #3315; Issue #3678: files the follow-up when a fix run newly reports a gap); also adopts a marker-less agent-raised PR on the run's own `issue-<N>` branch (Issue #3804) from the summary committed at the verified pushed head, skipping if that head moved or the commit has no summary (Issue #4712), and is called by the Priority 1.64 reconcile pass (Issue #3760)                                                               |
|                             | [agent_pr_adoption.ts](../worker/deno/lib/agent_pr_adoption.ts)                                                   | Adopts the agent-raised PR on the run's own `issue-<N>` branch at every issue-run completion exit, rebuilding its body with the worker marker and digest (Issue #3804) from the summary committed at the verified pushed head, not the working tree, and skipping if that head moved or the commit has no summary (Issue #4712), and repairing a noncanonical title reference (Issue #4621)                                                                                                                                                                                     |
|                             | [pr_body_reconcile.ts](../worker/deno/lib/pr_body_reconcile.ts)                                                   | Priority 1.64 sweep: re-syncs an open fleet-authored PR body whose recorded `vibe-pr-summary` digest differs from the summary at its head after a push the worker did not make, rebuilding in a disposable shallow clone (Issue #3760)                                                                                                                                                                                                                                                                                                                                          |
|                             | [pr_body_sync_follow_up.ts](../worker/deno/lib/pr_body_sync_follow_up.ts)                                         | Files or reuses the parent's `idle-task` follow-up when a PR-body re-sync finds that a fix run newly reports a `partial` or `missing` criterion, after re-verifying the issue's content (Issue #3678)                                                                                                                                                                                                                                                                                                                                                                           |
|                             | [pr_feedback_drift_check.ts](../worker/deno/lib/pr_feedback_drift_check.ts)                                       | Post-agent drift check on review-fix runs: model pass, change-request quotes, Test Plan recount, one recovery turn (Issues #3143, #3244). Its mutation check (Issue #3750) was retired by Issue #5095. Docs-sweep and branch-outcome citation checks were removed (Issue #4234).                                                                                                                                                                                                                                                                                                |
|                             | [fenced_json.ts](../worker/deno/lib/fenced_json.ts)                                                               | Fence-tolerant reply unwrapping (`unwrapJsonFence`), used by revision parsing so one json or plain code fence around a JSON reply is tolerated (Issue #4115). The claim-correction caller was removed (Issue #4234).                                                                                                                                                                                                                                                                                                                                                            |
|                             | [doc_prose_claims.ts](../worker/deno/lib/doc_prose_claims.ts)                                                     | Safe manual/source path selection and the prose-against-code question the review-fix drift check asks (Issues #3347, #3715, #3731). The first-run claim check was removed (Issue #4234).                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [doc_prose_scope.ts](../worker/deno/lib/doc_prose_scope.ts)                                                       | Shared bounded scope of changed comments, attached headers and affected manual sections for the review-fix drift check (Issues #3715, #3731). The first-run claim check was removed (Issue #4234).                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [summary_scrub_gate.ts](../worker/deno/lib/summary_scrub_gate.ts)                                                 | Refuses prompt-scrubbed HTML-comment/Mermaid markers in PR summaries at completion and in the local checker (Issue #3710)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
|                             | [change_request_quotes.ts](../worker/deno/lib/change_request_quotes.ts)                                           | Parses a change request's findings and quoted spans; flags quoted PR-summary sentences still present in a summary; called by the drift check (Issue #3244)                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [test_plan_recount.ts](../worker/deno/lib/test_plan_recount.ts)                                                   | Counts test declarations at the head and flags stale Test Plan counts (Issue #3143), including a paired `N passed, M failed` result checked as N + M (Issue #3381); several counts over several files are compared file by file or reported unchecked (Issue #3356); each count in a mixed unit is decided on its own, so a whole-file count is compared and only a partial figure is unchecked (Issue #3740)                                                                                                                                                                   |
|                             | [pr_comments.ts](../worker/deno/lib/pr_comments.ts)                                                               | PR comment/feedback detection and processing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                             | [pr_evidence.ts](../worker/deno/lib/pr_evidence.ts)                                                               | Screenshot processing and evidence validation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [pr_issue_linking.ts](../worker/deno/lib/pr_issue_linking.ts)                                                     | Ensure PRs reference closing issues                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
|                             | [pr_auto_merge.ts](../worker/deno/lib/pr_auto_merge.ts)                                                           | Auto-merge enablement and catch-up                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [pr_branch_update.ts](../worker/deno/lib/pr_branch_update.ts)                                                     | PR branch update operations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
|                             | [pr_branch_update_failure_streak.ts](../worker/deno/lib/pr_branch_update_failure_streak.ts)                       | Consecutive branch-update failures per `(repo, branch)` — escalate once, then skip                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [pr_ci_processor.ts](../worker/deno/lib/pr_ci_processor.ts)                                                       | CI failure processing workflow                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [ci_fix_attempt_markers.ts](../worker/deno/lib/ci_fix_attempt_markers.ts)                                         | CI-fix attempt/deferral PR comment markers, parsed with fleet-author verification                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
|                             | [pr_feedback_processor.ts](../worker/deno/lib/pr_feedback_processor.ts)                                           | PR feedback processing workflow                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [pr_maintenance.ts](../worker/deno/lib/pr_maintenance.ts)                                                         | PR maintenance operations (branch updates, auto-merge, cleanup)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [pr_spelling_processor.ts](../worker/deno/lib/pr_spelling_processor.ts)                                           | Spelling failure processing workflow                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
|                             | [claim_pr_comment.ts](../worker/deno/lib/claim_pr_comment.ts)                                                     | Atomic PR comment claiming to prevent duplicates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                             | [pr_review_claim_lease.ts](../worker/deno/lib/pr_review_claim_lease.ts)                                           | Heartbeat-renewed lease that keeps a `pr_review` claim alive without dismissing the review at claim time                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [pr_ci_checks.ts](../worker/deno/lib/pr_ci_checks.ts)                                                             | CI check monitoring                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
|                             | [pr_retarget.ts](../worker/deno/lib/pr_retarget.ts)                                                               | PR retargeting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [branch_cleanup.ts](../worker/deno/lib/branch_cleanup.ts)                                                         | Stale branch cleanup after PR merge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
|                             | [remote_branch_delete.ts](../worker/deno/lib/remote_branch_delete.ts)                                             | Remote-branch deletion chokepoint — refuses protected, head-PR, base-PR and unreadable branches                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [milestone_close_housekeeping.ts](../worker/deno/lib/milestone_close_housekeeping.ts)                             | Milestone-close sweep — drops a closed milestone's worktrees, local branches and stream session on the next scan                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Git operations**          |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [git_branch.ts](../worker/deno/lib/git_branch.ts)                                                                 | Branch management and sync                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [git_push.ts](../worker/deno/lib/git_push.ts)                                                                     | Push operations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [git_pull.ts](../worker/deno/lib/git_pull.ts)                                                                     | Pull operations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [git_push_recovery.ts](../worker/deno/lib/git_push_recovery.ts)                                                   | Push rejection recovery                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [git_conflict_resolution.ts](../worker/deno/lib/git_conflict_resolution.ts)                                       | Automatic conflict resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [git_state_recovery.ts](../worker/deno/lib/git_state_recovery.ts)                                                 | Git state recovery                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [git_repo_validation.ts](../worker/deno/lib/git_repo_validation.ts)                                               | Repository validation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                             | [git_timeout.ts](../worker/deno/lib/git_timeout.ts)                                                               | Timeout wrappers for git operations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **GitHub integration**      |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [gh_wrapper.ts](../worker/deno/lib/gh_wrapper.ts)                                                                 | Timeout wrappers for `gh` CLI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [gh_auth.ts](../worker/deno/lib/gh_auth.ts)                                                                       | GitHub CLI authentication checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                             | [github_status.ts](../worker/deno/lib/github_status.ts)                                                           | GitHub user status updates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [github.ts](../worker/deno/lib/github.ts)                                                                         | GitHub API utilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
|                             | [github_app_auth.ts](../worker/deno/lib/github_app_auth.ts)                                                       | GitHub App authentication                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
|                             | [github_errors.ts](../worker/deno/lib/github_errors.ts)                                                           | GitHub error handling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Claude integration**      |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [claude_executor.ts](../worker/deno/lib/claude_executor.ts)                                                       | Low-level Claude CLI subprocess execution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
|                             | [claude_runner.ts](../worker/deno/lib/claude_runner.ts)                                                           | Claude execution, retry, timeout, health                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [claude_auth.ts](../worker/deno/lib/claude_auth.ts)                                                               | Claude CLI authentication detection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
|                             | [prompt_builder.ts](../worker/deno/lib/prompt_builder.ts)                                                         | Prompt assembly from templates and context                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [implementation_comments.ts](../worker/deno/lib/implementation_comments.ts)                                       | Selects and bounds the issue comments the implementation prompt carries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [owner_direction.ts](../worker/deno/lib/owner_direction.ts)                                                       | Trusted-author direction from the milestone parent and linked issue, for issue and review-fix runs (#3205)                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [prompt_manager.ts](../worker/deno/lib/prompt_manager.ts)                                                         | Prompt template versioning and selection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [model_fallback.ts](../worker/deno/lib/model_fallback.ts)                                                         | Model tier hierarchy and fallback mapping on rate limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [credit_tracker.ts](../worker/deno/lib/credit_tracker.ts)                                                         | Credit tracking, model fallback events, and token usage logging                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [token_usage.ts](../worker/deno/lib/token_usage.ts)                                                               | Token usage tracking utilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [answer_sanitiser.ts](../worker/deno/lib/answer_sanitiser.ts)                                                     | Strip meta-commentary from Claude answers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
|                             | [prompt_leak_redaction.ts](../worker/deno/lib/prompt_leak_redaction.ts)                                           | Mask echoed system-prompt content in public answers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
|                             | [prompt_builder_cache.ts](../worker/deno/lib/prompt_builder_cache.ts)                                             | SHA-based prompt compilation cache                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [prompt_cache.ts](../worker/deno/lib/prompt_cache.ts)                                                             | Per-repo prompt caching with content hashing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                             | [prompt_hash.ts](../worker/deno/lib/prompt_hash.ts)                                                               | SHA-256 prompt content hashing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [context_budget.ts](../worker/deno/lib/context_budget.ts)                                                         | Context window budget estimation, monitoring, and hard ceiling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [context_budget_guard.ts](../worker/deno/lib/context_budget_guard.ts)                                             | Shared prompt component breakdown and planning hand-off for the context ceiling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [verbosity.ts](../worker/deno/lib/verbosity.ts)                                                                   | Verbosity level resolution and prompt injection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [session_resume.ts](../worker/deno/lib/session_resume.ts)                                                         | CLI session continuity with `--session-id` / `--resume`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [session_compaction.ts](../worker/deno/lib/session_compaction.ts)                                                 | Progressive three-tier session compaction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Question answering**      |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [comment_filter.ts](../worker/deno/lib/comment_filter.ts)                                                         | Comment filtering for follow-up questions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
|                             | [question_clarification.ts](../worker/deno/lib/question_clarification.ts)                                         | Clarification request detection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [partial_answer.ts](../worker/deno/lib/partial_answer.ts)                                                         | Post partial answers on timeout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [question_processor.ts](../worker/deno/lib/question_processor.ts)                                                 | Question answering workflow processing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
|                             | [planning_processor.ts](../worker/deno/lib/planning_processor.ts)                                                 | Planning workflow and sub-issue relationship tracking                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                             | [refinement_processor.ts](../worker/deno/lib/refinement_processor.ts)                                             | Issue refinement workflow processing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
|                             | [revision_processor.ts](../worker/deno/lib/revision_processor.ts)                                                 | PR revision processing workflow                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Resilience and recovery** |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [failure_tracker.ts](../worker/deno/lib/failure_tracker.ts)                                                       | Consecutive failure tracking with persistent state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [repo_failure_tracker.ts](../worker/deno/lib/repo_failure_tracker.ts)                                             | Per-repo failure tracking within scan cycles                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                             | [repo_blocked_alert.ts](../worker/deno/lib/repo_blocked_alert.ts)                                                 | Alert when open PRs block all repo issues                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
|                             | [circuit_breaker.ts](../worker/deno/lib/circuit_breaker.ts)                                                       | Circuit breaker with persistent state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                             | [cooldown_state.ts](../worker/deno/lib/cooldown_state.ts)                                                         | Issue retry cooldown with persistent state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [coding_failure_ladder.ts](../worker/deno/lib/coding_failure_ladder.ts)                                           | Routes non-transient coding-run failures into the `failed-once` ladder and its escalating cooldown (Issues #1949, #4158)                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [label_route_failure_cooldown.ts](../worker/deno/lib/label_route_failure_cooldown.ts)                             | Records and honours the escalating cooldown for planning and question failures (Issue #5376)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                             | [crash_notification.ts](../worker/deno/lib/crash_notification.ts)                                                 | Operator alerts via issue comments and webhooks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [crash_cleanup.ts](../worker/deno/lib/crash_cleanup.ts)                                                           | Trap handler for unexpected exit cleanup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [failure_diagnosis.ts](../worker/deno/lib/failure_diagnosis.ts)                                                   | Failure root cause analysis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
|                             | [stuck_issue_detector.ts](../worker/deno/lib/stuck_issue_detector.ts)                                             | Heartbeat-based stuck detection with orphan recovery                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
|                             | [retry.ts](../worker/deno/lib/retry.ts)                                                                           | Rate-limit aware retry with backoff (Deno)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [rate_limit_jitter.ts](../worker/deno/lib/rate_limit_jitter.ts)                                                   | Jitter for rate-limit retry intervals                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                             | [rate_limit_signal.ts](../worker/deno/lib/rate_limit_signal.ts)                                                   | Rate-limit signal coordination                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [shared_cooldown.ts](../worker/deno/lib/shared_cooldown.ts)                                                       | Shared cooldown state across workers via GitHub issue comments                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [health_check_cache.ts](../worker/deno/lib/health_check_cache.ts)                                                 | Periodic health check caching                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [fault_tolerance_counters.ts](../worker/deno/lib/fault_tolerance_counters.ts)                                     | Structured event counters for observability                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
|                             | [timeout_tracker.ts](../worker/deno/lib/timeout_tracker.ts)                                                       | Per-repository timeout tracking                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [stale_workflow_detector.ts](../worker/deno/lib/stale_workflow_detector.ts)                                       | Stale workflow label detection and cleanup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [pr_branch_lock.ts](../worker/deno/lib/pr_branch_lock.ts)                                                         | Distributed lock for PR branch updates and CI fixes — acquire, renew, release                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [stale_branch_lineage.ts](../worker/deno/lib/stale_branch_lineage.ts)                                             | Detect a branch whose work the base already carries as a squash, and rebase it past that merge before the push                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [branch_conflict_pass.ts](../worker/deno/lib/branch_conflict_pass.ts)                                             | One agent merge-and-fix pass when the pre-PR merge declines — re-measured, restored on failure, handed to the conflict ladder with one comment                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [work_fingerprint.ts](../worker/deno/lib/work_fingerprint.ts)                                                     | 12-hex hash of the branch's tracked tree minus the worker's own handover note, carried as `work=<hex>` on release comments (Issue #5726)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [self_heal_recovery.ts](../worker/deno/lib/self_heal_recovery.ts)                                                 | `decideSelfHealRecovery`: reads the attempt tally and picks resume, decompose, narrow-scope, defer or proceed for repeated timeouts (Issue #5726)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Security scan**           |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [security_scanner.ts](../worker/deno/lib/security_scanner.ts)                                                     | Four-phase scan executor — loads + substitutes the prompt, runs Claude with Write/Edit disallowed and Bash allowed so Claude can call `gh issue create` (outcome-only contract,)                                                                                                                                                                                                                                                                                                                                                                                                |
|                             | [idle_task_templates/security_scan_template.ts](../worker/deno/lib/idle_task_templates/security_scan_template.ts) | Idle-task template wrapper — snapshots open `security`-labelled issues before and after the scan, diffs to compute newly-filed issues, renders the close-comment summary                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [security_finding_id.ts](../worker/deno/lib/security_finding_id.ts)                                               | Finding-id hashing for the dedup marker comment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [suppression_comments.ts](../worker/deno/lib/suppression_comments.ts)                                             | In-source `security-scan-ignore` marker grammar (`noqa`, `eslint-disable-next-line`, …) with mandatory `author=` / `expires=` / reason governance and the per-run suppression report                                                                                                                                                                                                                                                                                                                                                                                            |
|                             | [label_security.ts](../worker/deno/lib/label_security.ts)                                                         | Strips workflow labels from filed `security` issues on each scan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                             | [security_fix_gate.ts](../worker/deno/lib/security_fix_gate.ts)                                                   | Patch-verification gate for PRs closing a `security` finding — diff-asserted test evidence, executed red-to-green check and a self-reported trigger-closed statement                                                                                                                                                                                                                                                                                                                                                                                                            |
|                             | [security_fix_discrimination.ts](../worker/deno/lib/security_fix_discrimination.ts)                               | Runs the security fix's named Deno or Rust test at the head and at the merge-base in a disposable checkout (Issue #3659)                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [security_fix_gate_feedback.ts](../worker/deno/lib/security_fix_gate_feedback.ts)                                 | States the gate's evidence contract in the prompt and carries a blocked verdict into the next attempt via run state                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Configuration**           |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [config.ts](../worker/deno/lib/config.ts)                                                                         | Configuration loading                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                             | [config_defaults.ts](../worker/deno/lib/config_defaults.ts)                                                       | Single source of truth for operational constants                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                             | [config_mapping.ts](../worker/deno/lib/config_mapping.ts)                                                         | Configuration mapping                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                             | [config_validator.ts](../worker/deno/lib/config_validator.ts)                                                     | Configuration validation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [operational_defaults.ts](../worker/deno/lib/operational_defaults.ts)                                             | Centralised operational constants                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
|                             | [feature_availability.ts](../worker/deno/lib/feature_availability.ts)                                             | Feature detection and graceful degradation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [repo_config.ts](../worker/deno/lib/repo_config.ts)                                                               | Per-repo configuration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
|                             | [legacy_in_repo_config_warning.ts](../worker/deno/lib/legacy_in_repo_config_warning.ts)                           | Warns on a leftover `.vibecoder.json` — in-repo config removed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Infrastructure**          |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [pid_guard.ts](../worker/deno/lib/pid_guard.ts)                                                                   | Single-instance locking                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [logger.ts](../worker/deno/lib/logger.ts)                                                                         | Structured logging with skip reasons and timing metrics                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [log_rotation.ts](../worker/deno/lib/log_rotation.ts)                                                             | Size-based log rotation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [worker_log_gzip.ts](../worker/deno/lib/worker_log_gzip.ts)                                                       | Gzips prior runs' worker logs at worker start                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [worker_log_cleanup.ts](../worker/deno/lib/worker_log_cleanup.ts)                                                 | Age-based worker-log retention, plain and gzipped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
|                             | [disk_space.ts](../worker/deno/lib/disk_space.ts)                                                                 | Disk space management                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                             | [run_core.ts](../worker/deno/lib/run_core.ts)                                                                     | Main loop and priority dispatch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [run_core_production_deps.ts](../worker/deno/lib/run_core_production_deps.ts)                                     | Production dependency wiring for run-core                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
|                             | [run_entrypoint.ts](../worker/deno/lib/run_entrypoint.ts)                                                         | Run entrypoint logic                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
|                             | [heartbeat.ts](../worker/deno/lib/heartbeat.ts)                                                                   | Heartbeat tracking for stuck-issue detection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                             | [live_slot_holds.ts](../worker/deno/lib/live_slot_holds.ts)                                                       | Issues live slots own — recovery passes never touch them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [run_housekeeping.ts](../worker/deno/lib/run_housekeeping.ts)                                                     | Startup housekeeping orchestration and signal-driven cleanup (terminate descendants, remove PID file)                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                             | [merged_pr_issue_sweep.ts](../worker/deno/lib/merged_pr_issue_sweep.ts)                                           | Housekeeping sweep closing issues whose fix already merged and landed (Issue #504)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [milestone_rollback_marker.ts](../worker/deno/lib/milestone_rollback_marker.ts)                                   | The fleet-authored milestone roll-back marker both merged-PR closers honour, so a reverted child stays reopened (Issue #1770)                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [missing_criterion_close_guard.ts](../worker/deno/lib/missing_criterion_close_guard.ts)                           | A PR whose closure block marks a criterion `partial` or `missing` is raised as `Part of #N`, and the merged-PR closers keep its issue queued for completion (Issue #3177)                                                                                                                                                                                                                                                                                                                                                                                                       |
|                             | [milestone_rollback_requeue.ts](../worker/deno/lib/milestone_rollback_requeue.ts)                                 | After a successful roll-back, reopen and re-queue each reverted child and close its PRs; after a failed one, escalate once on an issue that already exists (Issue #1781)                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [quality_gate.ts](../worker/deno/lib/quality_gate.ts)                                                             | Quality gate entry point                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [quality_helpers.ts](../worker/deno/lib/quality_helpers.ts)                                                       | Quality check runner utilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Utilities**               |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [array_utils.ts](../worker/deno/lib/array_utils.ts)                                                               | Array shuffling and manipulation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                             | [file_utils.ts](../worker/deno/lib/file_utils.ts)                                                                 | Atomic file writes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [temp_utils.ts](../worker/deno/lib/temp_utils.ts)                                                                 | Safe temporary file creation and cleanup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [path_bootstrap.ts](../worker/deno/lib/path_bootstrap.ts)                                                         | PATH setup for cross-platform tool discovery                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                             | [run_bootstrap.ts](../worker/deno/lib/run_bootstrap.ts)                                                           | Worker bootstrap prelude orchestration — PATH, run-id, log init, default branch, updates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [checkout_update.ts](../worker/deno/lib/checkout_update.ts)                                                       | Host-side worker-checkout update and its consecutive-failure escalation (Issues #512, #513)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
|                             | [security.ts](../worker/deno/lib/security.ts)                                                                     | Input validation and sanitisation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
|                             | [validation.ts](../worker/deno/lib/validation.ts)                                                                 | General validation utilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                             | [command_args.ts](../worker/deno/lib/command_args.ts)                                                             | Command argument parsing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                             | [commands.ts](../worker/deno/lib/commands.ts)                                                                     | Command registry utilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [direct_merge.ts](../worker/deno/lib/direct_merge.ts)                                                             | Direct merge utilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
|                             | [repo_availability.ts](../worker/deno/lib/repo_availability.ts)                                                   | Milestone-aware repo availability checking                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [mermaid_validator.ts](../worker/deno/lib/mermaid_validator.ts)                                                   | Mermaid gitGraph syntax validation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [software_updates.ts](../worker/deno/lib/software_updates.ts)                                                     | Software update checks (Deno)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [terminal_title.ts](../worker/deno/lib/terminal_title.ts)                                                         | Terminal title updates (Deno)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [console_style.ts](../worker/deno/lib/console_style.ts)                                                           | The one `ℹ`/`✓`/`⚠`/`✗` glyph-and-colour pairing the Deno setup surfaces print through, plus the bracketed-default helper (Issue #870). `setup.sh` keeps its own copy — it prints before Deno is installed                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [worker_identity.ts](../worker/deno/lib/worker_identity.ts)                                                       | Worker identity (Deno)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
|                             | [issue_worker.ts](../worker/deno/lib/issue_worker.ts)                                                             | Issue processing orchestration in Deno                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
|                             | [issue_worker_wiring.ts](../worker/deno/lib/issue_worker_wiring.ts)                                               | Issue worker dependency wiring                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [shell_helpers.ts](../worker/deno/lib/shell_helpers.ts)                                                           | Shell integration helper utilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Milestone management**    |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [milestone_completion.ts](../worker/deno/lib/milestone_completion.ts)                                             | Milestone completion detection and consolidation PR                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
|                             | [milestone_open_children.ts](../worker/deno/lib/milestone_open_children.ts)                                       | Authoritative (fresh, uncached) open-children count that vetoes milestone finalisation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
|                             | [milestone_dependency_hold.ts](../worker/deno/lib/milestone_dependency_hold.ts)                                   | Flags each sub-issue's declared `Depends on #N` references still pending (open, or closed into a different still-open milestone), so the summary PR merge waits for them (Issue #3014)                                                                                                                                                                                                                                                                                                                                                                                          |
|                             | [milestone_progress.ts](../worker/deno/lib/milestone_progress.ts)                                                 | Milestone progress notifications                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                             | [milestone_priority.ts](../worker/deno/lib/milestone_priority.ts)                                                 | Configurable issue ordering within milestones                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [milestone_branch_sync.ts](../worker/deno/lib/milestone_branch_sync.ts)                                           | Periodic milestone branch sync with default branch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [milestone_default_tip.ts](../worker/deno/lib/milestone_default_tip.ts)                                           | Reads `git rev-parse origin/<default>` for the sync's cadence gate, so a cycle in which the default tip did not move syncs nothing                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [milestone_presync.ts](../worker/deno/lib/milestone_presync.ts)                                                   | Brings a milestone branch level with the default branch before a child issue branch is cut from it, charged to the same conflict ledger, and reports the pacing the claim scan skips on                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [milestone_conflict_agent_binding.ts](../worker/deno/lib/milestone_conflict_agent_binding.ts)                     | The one binding of the ladder's agent rung — same instructions, same branch target and same grant-sized timeout for the periodic sweep and a child run's pre-cut sync alike                                                                                                                                                                                                                                                                                                                                                                                                     |
|                             | [pr_raise_sync.ts](../worker/deno/lib/pr_raise_sync.ts)                                                           | PR-raise sync point: merges the milestone up to the default branch, then merges the base into the feature branch — plain pushes, never a rebase (Issue #2809)                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [intent_revalidation.ts](../worker/deno/lib/intent_revalidation.ts)                                               | Per-claim intent revalidation: commits dated since the issue opened (GitHub's `since` filter is by commit date) that touch files it names or INTENT.md, on the default and milestone branches; a named path that no such commit touched is checked only when it is a file at that path on a reviewed branch, else listed as not checked; a commit a trusted owner line names and authorises or supersedes is quoted with that line for the agent, never clear; a failed or INCOMPLETE read is never clear, and with nothing to reconcile the record is unverified (Issue #5690) |
|                             | [delivered_fix_guard.ts](../worker/deno/lib/delivered_fix_guard.ts)                                               | Delivered-fix guard: compares a merged tree with what the base tip changed since the merge base and reports restored obsolete values, stale test expectations and dropped delivered lines (Issue #5691)                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [milestone_merge_gate.ts](../worker/deno/lib/milestone_merge_gate.ts)                                             | Type-checks the sync's merged tree before it is pushed, and refuses the push when it does not compile                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                             | [milestone_sync_conflict.ts](../worker/deno/lib/milestone_sync_conflict.ts)                                       | Reports a sync merge that conflicted — the files that collided and both sides' commits — on the cycle it happened                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
|                             | [milestone_conflict_triage.ts](../worker/deno/lib/milestone_conflict_triage.ts)                                   | Decides a conflicted sync file by file — superset, duplicate fix, test-file union, both-sides-appended union — and prepares both sides for a human when no rule can settle it                                                                                                                                                                                                                                                                                                                                                                                                   |
|                             | [milestone_conflict_git.ts](../worker/deno/lib/milestone_conflict_git.ts)                                         | Reads both sides out of the conflicted index, gathers the per-issue test evidence, union-merges a test file and stages what the triage decided                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [rust_use_union.ts](../worker/deno/lib/rust_use_union.ts)                                                         | Folds a textual union's duplicated Rust `use` declarations back into one before the resolution gate checks it (Issue #3007)                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
|                             | [milestone_conflict_ladder.ts](../worker/deno/lib/milestone_conflict_ladder.ts)                                   | Climbs the rungs the triage left: the dependency rules, then the resolution agent, naming the rung that settled each file                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
|                             | [milestone_gate_repair.ts](../worker/deno/lib/milestone_gate_repair.ts)                                           | Offers a failed verification back to the agent rung — bounded repair rounds on the same clone, carrying the gate's output — before any human sees it (Issue #1965); a Rust toolchain gap is escalated without one (Issue #3255)                                                                                                                                                                                                                                                                                                                                                 |
|                             | [milestone_resolution_gate.ts](../worker/deno/lib/milestone_resolution_gate.ts)                                   | Verifies a resolution the worker made itself against the repo's own check, manifest check and unit suite before it can be pushed                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                             | [milestone_gate_wedge.ts](../worker/deno/lib/milestone_gate_wedge.ts)                                             | Concludes a gate refusal no retry can change: counts the repeat, holds the milestone's issues back until either tip moves, and files one worker diagnostic in VibeCoder (Issue #2388)                                                                                                                                                                                                                                                                                                                                                                                           |
|                             | [milestone_branch_self_heal.ts](../worker/deno/lib/milestone_branch_self_heal.ts)                                 | Recreate a deleted branch for an open milestone with open children, and retarget stranded child PRs                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
|                             | [milestone_health.ts](../worker/deno/lib/milestone_health.ts)                                                     | Milestone health diagnostics                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                             | [resurrected_file_check.ts](../worker/deno/lib/resurrected_file_check.ts)                                         | Detects files the default branch deleted that a milestone branch still carries, naming the commit that deleted each                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
|                             | [merge_conflict_stages.ts](../worker/deno/lib/merge_conflict_stages.ts)                                           | Reads a conflicted path's merge stages, so a modify/delete resolves as a delete instead of reviving removed code                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Issue processing phases** |                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                             | [clarity_assessment.ts](../worker/deno/lib/clarity_assessment.ts)                                                 | Issue clarity assessment logic                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [execute_claude_phase.ts](../worker/deno/lib/execute_claude_phase.ts)                                             | Claude execution phase                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
|                             | [quality_gate_phase.ts](../worker/deno/lib/quality_gate_phase.ts)                                                 | Quality gate phase                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                             | [phases/completion_phase.ts](../worker/deno/lib/phases/completion_phase.ts)                                       | PR completion phase — push, PR creation, screenshot and security-fix gates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [standing_violation_routing.ts](../worker/deno/lib/standing_violation_routing.ts)                                 | Finds standing Standards violations on the branch's own diff lines; routes them to a code-capable recovery turn and posts any that survive on the PR (Issues #3382, #4291)                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [pr_summary_loader.ts](../worker/deno/lib/pr_summary_loader.ts)                                                   | PR summary file loading                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                             | [screenshot_validation.ts](../worker/deno/lib/screenshot_validation.ts)                                           | Screenshot evidence validation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [imgbb_upload.ts](../worker/deno/lib/imgbb_upload.ts)                                                             | ImgBB screenshot upload client                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                             | [failure_message.ts](../worker/deno/lib/failure_message.ts)                                                       | Failure message formatting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                             | [subprocess_timeout.ts](../worker/deno/lib/subprocess_timeout.ts)                                                 | Subprocess timeout management                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
