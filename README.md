<p align="center">
  <img src="docs/social/vibe-coder-banner.png"
       alt="Vibe Coder — a smiling purple robot mascot between two code brackets"
       width="900">
</p>

# 🚀 VibeCoder

**Create GitHub issues from your phone, get PRs (Pull Requests) automatically,
review and request fixes with a thumbs up.**

VibeCoder is an automated GitHub issue worker driven by a coding-agent CLI. It
monitors your repositories, picks up issues, writes code, runs quality checks,
and opens pull requests — all without you touching a keyboard.

It is **provider agnostic**: `claude`
([Claude Code](https://docs.anthropic.com/en/docs/claude-code)) is the default,
and `codex` (the OpenAI Codex CLI), `gemini` (the Gemini CLI) and `deepseek`
(DeepSeek, served through the Claude Code CLI) are built in and chosen by
configuration — see [Choose your coding agent](#-choose-your-coding-agent).

## 🔄 How It Works

```mermaid
sequenceDiagram
    actor You
    participant Worker as 🤖 VibeCoder Worker
    participant Agent as 🧠 Coding agent
    participant GitHub as 🐙 GitHub

    You->>GitHub: Create issue (from phone)
    GitHub->>Worker: Detect & self-assign
    Worker->>Worker: Create feature branch
    Worker->>Agent: Work on issue
    Agent->>Worker: Code changes
    Worker->>Worker: Run quality checks
    Worker->>GitHub: Create PR
    GitHub->>You: PR appears for review
    You->>GitHub: Leave feedback (thumbs up)
    GitHub->>Worker: Fix feedback & push
    Worker->>Agent: Apply feedback
    Agent->>Worker: Updated code
    Worker->>GitHub: Updated PR ready
    You->>GitHub: Approve & merge
```

## 🔌 Choose your coding agent

The coding agent is a **separable layer** — every workflow above is the worker's,
not the vendor's, so swapping the agent changes which CLI writes the code and
nothing else. Four providers are built in:

| Provider id        | Agent       | Credential file         |
| ------------------ | ----------- | ----------------------- |
| `claude` (default) | Claude Code | `claude/provider.env`   |
| `codex`            | Codex CLI   | `codex/provider.env`    |
| `gemini`           | Gemini CLI  | `gemini/provider.env`   |
| `deepseek`         | DeepSeek (Claude Code CLI) — Anthropic's CLI pointed at DeepSeek's Anthropic-compatible endpoint | `deepseek/provider.env` |

`deepseek` is the one row that needs a word of explanation: DeepSeek ships no
CLI of its own, so the provider installs Anthropic's CLI under the `deepseek`
command and points it at `https://api.deepseek.com/anthropic`. Its credential
is therefore a **DeepSeek** key, and Anthropic's own credentials are withheld
from it — no vendor's secret reaches another vendor's agent.

One credential file per vendor is the rule, with one optional exception: a host
holding several Claude **subscriptions** may add `claude/provider-2.env`,
`provider-3.env` and so on by hand, and each run starts on whichever of them
has the most budget left, naming its choice in the startup log. Nothing changes
for a host with a single credential
([Several Claude tokens](docs/SETUP.md#several-claude-tokens)).

Select one with the `agent_provider` key in `.config.json`:

```json
{
  "agent_provider": "codex",
  "agent_providers": ["codex"]
}
```

Mixed Claude/Codex hosts can opt into quota-aware selection before each work
item. Only credentials proved to be fixed-price subscriptions are candidates;
API-key and unknown-billing accounts are never selected:

```json
{
  "agent_providers": ["claude", "codex"]
}
```

Auto mode is the default whenever two or more subscription-capable providers
(Claude, Codex, Gemini) are enabled (Issue #5089), except that a provider
other than the preferred `agent_provider` (default `claude`) whose current
credentials are proved metered (an API key alone) does not count, so Claude
plus a Gemini on only an API key stays pinned. The preferred provider always
counts, because pinning it on a metered key would spend per token while auto
routes away from it. Set
`agent_provider_mode: "pinned"` to keep one provider. The provider with the
most remaining quota wins; an exact tie is not broken, and `agent_provider`
plays no part in the choice. An explicit
per-invocation provider remains absolute, and `VIBE_AGENT_PROVIDER` can pin an
enabled provider for that process. If every eligible subscription is exhausted
or unavailable, the worker waits instead of falling through to metered usage.

`agent_providers` lists every provider enabled for a run: each gets its own
credential file, its own startup preflight and its own read-only container
mount, so no vendor's secret reaches another vendor's agent. It must include
the active provider. `VIBE_AGENT_PROVIDER` and `VIBE_AGENT_PROVIDERS`
(comma-separated) still select a provider on a host whose configuration file
names none, but they no longer override the file — the file wins, as it does
for every other setting
([1.4.0](docs/RELEASE-NOTES.md#140--the-config-file-wins-over-the-environment)).

An id that is set but not registered fails loudly at startup with the supported
ids named — the worker never silently falls back to the default and runs an
agent you did not choose.

The default container image installs Claude Code alone, and the launcher builds
the image with whatever `agent_providers` lists — it passes the set as
`--build-arg AGENT_PROVIDERS` and mixes it into the image tag, so a Codex-only
host builds and runs a Codex image rather than reusing the default one.

- [Container Image — the coding-agent provider layer](docs/CONTAINER.md#the-coding-agent-provider-layer)
  — how the seam works, what the image installs, and how to add the next
  provider.
- [Configuration Reference](docs/CONFIGURATION.md#-configuration-defaults) —
  the provider-selection keys in full.
- [Setup Guide](docs/SETUP.md#choosing-the-coding-agent) — provisioning each
  vendor's credentials.
- [Quorum](docs/QUORUM.md) — running several providers at once, so two agents
  draft a plan and a third judges it.
- [Model Selection, Sessions & Caching — provider applicability](docs/MODEL-AND-CACHING.md#provider-applicability)
  — which documented model, session and caching behaviours you still get under
  each provider, and what the others do instead.

## ✨ Key Features

- **Issue-to-PR pipeline** — Write an issue, get a PR. The worker handles
  branching, coding, testing, and PR creation.
- **Review feedback loop** — Leave comments on the PR, thumbs-up to trigger
  fixes. The worker responds to feedback and pushes updates.
- **Clarification & refinement** — If the issue is unclear, the worker asks
  questions before starting. You can also refine issues collaboratively.
- **Planning mode** — Add the `planning` label to get task breakdowns and
  sub-issues instead of direct implementation.
- **Question answering** — Add the `question` label to get answers about the
  codebase without implementation. The worker reads the issue and comments,
  posts an answer, removes the `question` label, and adds `needs-human` to
  signal it is your turn. Add `question` again to ask a follow-up.
- **Spelling auto-fix** — Failed spelling checks on PRs are automatically
  corrected.
- **CI failure auto-fix** — Failed CI (Continuous Integration) or integration
  checks on open PRs are automatically diagnosed and fixed.
- **Idle-task framework** — When no claimable work exists, the worker files a
  lowest-priority `idle-task` issue and runs one of the registered background
  templates (security, best-practices, test-audit, dependency, and documentation
  scans, among others), picked at random. See
  [`docs/IDLE-TASK-FRAMEWORK.md`](docs/IDLE-TASK-FRAMEWORK.md) for the full
  catalogue.
- **Security scans** — When the worker has no claimable work, it idle-runs a
  four-phase security scan against the least-recently-scanned monitored repo and
  files findings as `security`-labelled issues. See
  [`docs/SECURITY-SCAN.md`](docs/SECURITY-SCAN.md) for the operator manual.
- **Priority-based work queue** — PR feedback first, then spelling fixes, CI
  failure remediation, branch updates, auto-merge, branch cleanup, issue
  closure, milestone completion (with tracking issue), issue refinement,
  question answering, planning, then new issues (globally oldest across repos).
- **Cost optimisation** — Phase-based model selection (Opus 5.5 for
  complex work, with effort as the main lever; Haiku for routine tasks — see
  [Model, Caching & Batching](docs/MODEL-AND-CACHING.md) for the full routing
  rationale), SHA-based prompt compilation cache, prompt structure
  optimisation for Claude prompt caching, and per-issue token usage tracking.
  (The Anthropic Batch API was evaluated but deliberately not wired in — its
  async turnaround is incompatible with the worker's bounded interactive run;
  see [Model, Caching & Batching](docs/MODEL-AND-CACHING.md#batch-api).)
- **Post-run callbacks** — Optional `success` / `failure` / `always`
  executables run after a terminal issue run, plus an optional `cycle`
  heartbeat at the end of every scan loop and an optional `host_failure` hook
  the host launcher runs while a host-level failure persists, following the
  `success / failure / always` outcome semantics familiar from CI pipelines. The public extension point for fleet-specific
  reporting; a hook failure never rewrites the run's own result. The contract —
  ordering, the versioned context, the security boundary, portable examples and
  a conformance fixture an extension can run against its own hooks — is
  [Post-Run Callbacks](docs/CALLBACKS.md).
- **Per-repo configuration** — Operator-side `repo_config` in `.config.json`
  customises worker behaviour per repository (e.g., skip screenshots for
  CLI-only projects). Configuration is operator-side only — target repos carry
  no worker configuration.
- **Milestone enhancements** — Progress notifications, configurable issue
  ordering within milestones, periodic branch sync with the default branch,
  automatic roll-back of a stuck milestone branch (reverted children are
  reopened and re-queued; a roll-back with nothing left escalates once), with a
  rebuild from the base tip first once a roll-back has already been spent on the
  branch (Issue #4328), and milestone health diagnostics.
- **Self-healing** — Shadow-copy execution, automatic repo resets, disk cleanup,
  failure recovery, rate-limit handling, and crash resilience keep the worker
  running unattended. See
  [Resilience & Concurrency](docs/workflows/resilience-and-concurrency.md) for
  the full behaviour.
- **Safe by default** — Only processes issues from allowed authors with
  configured labels.
- **Extendable** — Add new functionality via Deno/TypeScript commands without
  modifying shell scripts.

## 🛡️ Quality and control (for managers and tech leads)

The Vibe Coder is a fast, capable assistant — but **nothing goes to the default
branch (prod) without your review**. No rogue merges, no surprises. Same as for
human developers: every change arrives as a PR; you review, request fixes, and
approve before merge. The "loss of control" worry is addressed by design: the
worker never bypasses your gates.

```mermaid
flowchart LR
  subgraph worker ["🤖 Worker"]
    W1["TDD, KISS, DRY"]
    W2["Opens PR"]
    W3["Runs quality.sh"]
    W1 --> W2 --> W3
  end
  subgraph gate ["🛡️ Your gate"]
    R["Review & approve"]
  end
  subgraph result ["✅ Result"]
    D[(Default / prod)]
  end
  worker --> R --> D
  style gate fill:#2d6a4f,stroke:#1b4332,color:#fff
  style result fill:#40916c,stroke:#2d6a4f,color:#fff
```

**Productivity with quality:** The worker is told to follow **TDD** (Test-Driven
Development), **KISS** (Keep It Simple), **DRY** (Don't Repeat Yourself), and
the rest of the playbook — and every PR runs the full quality gate
(`./quality.sh`: `deno test`, `deno lint`, `deno check`, `deno fmt --check`,
and semgrep over the changed files).
Have your cake and eat it too: more throughput, same (or better) gates. Full
coding standards: [Coding Standards](CODING-STANDARDS.md).

**Note for team leads and managers:** The productivity gains are real, but you
are now deploying code that you didn’t write and may not fully understand.
That’s why the review gate exists: treat every PR as code you’re taking
ownership of. Review, ask for changes, and only merge when you’re comfortable
maintaining what lands on the default branch.

## 🏁 Quick Start

### macOS / Linux

```bash
# Clone the repository
gh repo clone <your-org>/VibeCoder
cd VibeCoder

# Configure via environment variables (when run in a terminal, setup may optionally prompt for service-account paths)
VIBE_ALLOWED_AUTHOR=myusername \
VIBE_REPOS="myorg/repo1,myorg/repo2" \
./setup.sh

# Start the worker
./run.sh

# Move this host onto the newest release (setup pins a new host to a release;
# a frozen host logs a WARNING at each launch when a newer one exists). Rewrites
# the pins in .config.json and nothing else — the next launch installs exactly them.
./run.sh upgrade
```

See [Configuration — The upgrade loop](docs/CONFIGURATION.md#the-upgrade-loop)
for the notice, what the command changes, and the hand-edited pin.

### Windows (PowerShell)

```powershell
# Clone the repository
gh repo clone <your-org>/VibeCoder
cd VibeCoder

# Configure (same environment variables)
$env:VIBE_ALLOWED_AUTHOR = "myusername"
$env:VIBE_REPOS = "myorg/repo1,myorg/repo2"
.\setup.ps1  # PowerShell only — no bash, WSL or Git Bash needed

# Start the worker
.\run.ps1
```

`setup.ps1` is the twin of `setup.sh`: it delegates every
platform-neutral step to the same Deno setup CLI and adds only the interactive
layer — the prompts, the credential flow (`gh` identity copy plus
`claude setup-token`, each proven with a live call), and the offer to register
the Task Scheduler entry that replaces the macOS LaunchAgent. Missing host
tools are offered one at a time via winget. A parity test compares the two
scripts, so neither can quietly drop a setup step the other keeps.

That is the whole deployment story: **`git clone` → configure credentials and
repos → `./run.sh` (or `run.ps1`)**. From then on the machine operates
unattended — it self-heals, rebuilds its container when the definition changes,
and is steered entirely through GitHub.

### 📡 An unattended appliance, controlled through GitHub

A Vibe Coder host is an **appliance**, not a workstation. The worker runs
inside a least-privilege container that sees four explicit host mounts, two
named volumes, and no other host data ([Containment](docs/CONTAINMENT.md)). The trade is deliberately
asymmetric — **generous resources, strict boundary**: inside the container the
worker gets all the memory, CPU and disk the host can give (it is sized to the
host, not rationed), while the boundary around it is absolute (see
[Design Principles](DESIGN-PRINCIPLES.md#generous-resources-strict-boundary)).
**GitHub is the sole normal remote control plane**: issues, comments, labels, repositories, commits and
pull requests. Humans steer the worker by labelling and commenting; the worker
reports progress, escalations and crashes the same way.

**SSH, Remote Desktop, screen sharing, a management UI and terminal access to
the host are not required for normal operation.** No inbound port is opened.
Local logs (the host log directory) remain useful for diagnosis, and a failure
inside a run is still reported through GitHub. A **host-level** failure — the
launcher crash-looping, the checkout update failing run after run — happens
before any issue is claimed, so it is reported through the deployment's own
[`callbacks.host_failure` hook](docs/CALLBACKS.md#host-level-failures--callbackshost_failure),
or, when none is configured, to the host log and the self-heal events. It is
never filed as an issue on a public repository.

For production, run via cron (macOS/Linux) or Task Scheduler (Windows) every 5
minutes:

```bash
# Linux (cron) — on macOS use ~/Library/Logs/vibe-coder/cron.log
*/5 * * * * /path/to/VibeCoder/run.sh >> ~/.local/state/vibe-coder/cron.log 2>&1
```

See the [Deployment Guide](docs/DEPLOYMENT.md) for systemd, launchd, Task
Scheduler, and other options.

## 🏗️ Architecture

The worker uses a **thin launcher + Deno TypeScript** architecture. Entry points
are minimal shell/PowerShell scripts that delegate to Deno for all business
logic. Cross-platform: macOS, Linux, and Windows.

`run.sh` and `run.ps1` launch the worker inside the
container image: both ask the same Deno `container-launch-plan` command what to
run, so the mounts and privilege flags are identical on every host. Containment
is mandatory (Issue #4): container is the only run mode — the former `native`
and macOS `seatbelt` opt-ins were removed, a `run_mode` (or `VIBE_RUN_MODE`)
that still names one fails loud with the removal explained, and a missing container runtime is a
loud failure with no host fallback. See
[Container Image](docs/CONTAINER.md) for the mount set and privilege flags,
[Containment](docs/CONTAINMENT.md) for the boundary, and
[Configuration](docs/CONFIGURATION.md#-run-mode) for the setting.

```mermaid
graph TD
    A["📦 run.sh / run.ps1 — Thin launcher (cron/launchd/Task Scheduler)"]
    C["🐳 vibe-coder container — least-privilege mounts, no host access"]
    B["🚀 Deno run-entrypoint — Worker driver (PID guard → bootstrap → housekeeping → loop)"]
    D["🦕 worker/deno/ — Worker commands, libraries and tests"]

    A -->|run container| C -->|exec deno| B --> D

    style A fill:#2d6a4f,stroke:#1b4332,color:#d8f3dc
    style C fill:#1b4332,stroke:#081c15,color:#d8f3dc
    style B fill:#40916c,stroke:#2d6a4f,color:#d8f3dc
    style D fill:#74c69d,stroke:#52b788,color:#081c15
```

The thin launcher `exec`s Deno directly on the `run-entrypoint` command — there
is no bash on the runtime path, so the worker runs natively on Windows
. Because Deno loads its modules at process start, the running
driver is immune to any mid-run change to the checkout — the same property the
old `worker/.run_core.sh` shadow-copy provided.

**Resilience features:** The worker is built to run unattended — a host-side
update of the checkout to the default branch before each launch (with the
driver immune to it), shallow clones with
on-demand history deepening, repo self-healing and
startup sweeps, two-tier disk cleanup, PID locking, time-limited runs, timeout
wrappers, rate-limit awareness with model fallback, crash-surviving failure
state, and multi-worker coordination. For the full detail see
[Resilience & Concurrency](docs/workflows/resilience-and-concurrency.md),
[Worker Internals](docs/INTERNALS.md), and
[Lessons learnt](docs/LESSONS-LEARNT.md).

## 📋 Requirements

The worker runs inside the container image — `container` is the default and
the only run mode (Issue #4) — so the host needs a container runtime and the
launcher, plus the build prerequisites for its host Rust executable:

- A supported **container runtime**: Apple
  [`container`](https://github.com/apple/container) on macOS,
  [Docker](https://docs.docker.com/get-docker/) or
  [Podman](https://podman.io/docs/installation) on Linux and Windows. Container
  mode never falls back to the host — with none available the launcher exits
  non-zero (there is no host mode to switch to). You do not have to install it by
  hand: `./setup.sh` (`.\setup.ps1` on Windows) run in a terminal offers to
  install and start it (see
  [Deployment](docs/DEPLOYMENT.md#interactive-install-offer)).
- [Deno](https://deno.com/) 2+ for the host commands awaiting migration.
- Python 3.11+ for the host executable installer and its version check.
- The pinned Rust compiler and Cargo from `container/tools.json`, and a C linker
  to build the host executable when its installed
  version differs. See [Host Rust executable](docs/DEPLOYMENT.md#host-rust-executable).
- `bash` (macOS/Linux) or [PowerShell](https://learn.microsoft.com/powershell/)
  (Windows PowerShell 5.1 or `pwsh` 7) to run the launcher.
- For the one-time `./setup.sh` / `.\setup.ps1` only: [Git](https://git-scm.com/)
  and an authenticated [GitHub CLI](https://cli.github.com/).

The coding-agent CLI, `gh`, `jq`, `timeout`, headless Chromium and the
monitored repositories' build toolchains are baked into the image. The host
needs only the launcher/build prerequisites above. See the
[Deployment Guide](docs/DEPLOYMENT.md#-run-mode-container-only) and
[Containment](docs/CONTAINMENT.md).

[ShellCheck](https://github.com/koalaman/shellcheck) is not run by
`./quality.sh`; each repository's CI owns its shell lint policy. The pre-push
gate runs that policy on affected scripts inside the worker container. Find
policies require the version pinned by CI. The fleet PR babysitter does not run
it (see the [babysitter manual](docs/workflows/fleet-pr-babysitter.md)).

Optional: [semgrep](https://semgrep.dev/docs/getting-started/quickstart) **is**
run by `./quality.sh`, over the branch's changed files, using the same
`p/default` ruleset as the blocking `semgrep.yml` PR check (Issue #559). It is
not baked into the image, so without it the stage reports `SKIPPED` and names
the remedy. Install it (`pipx install semgrep`) to meet SAST findings before
the push instead of after it.

## 📚 One set of instructions

Humans and AI agents follow the **same** standards — there is no per-provider
copy to drift. The standards live in the human documentation;
[`AGENTS.md`](AGENTS.md) is a thin pointer into it, not a parallel content
store.

```mermaid
flowchart LR
    H["👩‍💻 Humans"] --> S
    A["🤖 AI agents"] --> S
    P["📄 AGENTS.md<br/>(thin pointer)"] -. points to .-> S
    S["📚 One set of standards<br/>README + CODING-STANDARDS.md + DESIGN-PRINCIPLES.md + docs/"]
    style S fill:#2d6a4f,stroke:#1b4332,color:#fff
    style P fill:#adb5bd,stroke:#6c757d,color:#000
```

- **[Coding Standards](CODING-STANDARDS.md)** — the single source of truth for
  coding standards (spelling, KISS/DRY, TDD, quality gates, Deno conventions,
  commit safety, PR evidence, prompt-engineering guidance).
- **[Design Principles](DESIGN-PRINCIPLES.md)** — why each subsystem behaves the
  way it does, each linking its canonical operator manual under `docs/`.

## 📖 Documentation

| Document                                                                       | Description                                                                                                                                            |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **[Overview](docs/OVERVIEW.md)**                                               | Single-page walkthrough for developers and tech leads: what the Vibe Coder is, two modes (interactive vs backlog), workflow, coordination, and smarts  |
| **[Label Flows](docs/workflows/label-flows.md)**                               | **Which label when** — grill-me ↔ needs-human, planning vs work tiers, milestones, auto-merge, coloured journey diagrams                               |
| **[Usage Guide](docs/USAGE.md)**                                               | Creating issues, PR workflow, clarification, refinement, failure handling, prioritisation                                                              |
| **[Workflows Overview](docs/workflows/README.md)**                             | **User manual** for repo owners: how to assign issues, set up milestones/pseudo-projects, get work done. Issue/PR lifecycles, resilience, concurrency. |
| — [Label Flows](docs/workflows/label-flows.md)                                 | Which label when: grill-me, needs-human, planning, work tiers, milestones, auto-merge                                                                  |
| — [Issue Processing](docs/workflows/issue-processing.md)                       | Flow from issue discovery through branch creation, Claude coding, quality gate, and PR creation                                                        |
| — [PR Feedback & Upkeep](docs/workflows/pr-feedback.md)                        | Review feedback loop, spelling fixes, branch updates, auto-merge catch-up                                                                              |
| — [Merge-conflict Resolution](docs/workflows/merge-conflicts.md)              | Real merge of the base into a conflicting PR — both sides survive unless an originating issue explicitly supersedes the other — deterministic dependency rules before the agent, plus attempt bounds and escalation |
| — [Planning, Questions & Refinement](docs/workflows/planning-and-questions.md) | Non-coding workflows: planning mode, question answering, issue refinement, clarification phase                                                         |
| — [Projects & Dependencies](docs/workflows/projects-and-dependencies.md)       | Milestones as projects, issue relationships, dependencies, sub-issues                                                                                  |
| — [Milestones](docs/workflows/milestones.md)                                   | Unlocks productivity: safely work many issues overnight/weekend; quality gates on every PR; no code to default without your review of the final PR     |
| — [Milestone Sync Overhead](docs/milestone-sync-overhead.md)                   | How many sync and conflict PRs milestones cost, what repeats, and the guard against identical sync re-pushes                                           |
| — [Resilience & Concurrency](docs/workflows/resilience-and-concurrency.md)     | Self-healing behaviour, restart model, issue claiming, multi-worker coexistence                                                                        |
| **[Quorum](docs/QUORUM.md)**                                                   | Operator manual for the `quorum` plan-off: the trigger, the two-draft/one-judge sequence, the result comment, every degradation path, the per-run cost, and the config keys |
| **[Configuration Reference](docs/CONFIGURATION.md)**                           | Config file (`.config.json`), per-repo settings, authorised commenters                                                                                 |
| **[Subscription Allocation](docs/SUBSCRIPTION-ALLOCATION.md)**                | Dry-run-first experiment budgets, fixed-subscription admission, bounded allocation, measured capacity and rollback |
| **[Post-Run Callbacks](docs/CALLBACKS.md)**                                    | The extension contract: `success`/`failure`/`always`/`cycle` ordering, the host-side `host_failure` hook, the versioned context and every `VIBECODER_*` variable, path and container-visibility rules, session-log sensitivity, portable hook examples, the conformance fixture, and the health-tracking migration |
| **[Setup Guide](docs/SETUP.md)**                                               | Setup manual: what the automated setup script does, and the from-scratch manual path for macOS, Linux and Windows                                      |
| **[Deployment Guide](docs/DEPLOYMENT.md)**                                     | Installation, cron/systemd/launchd setup, logs, screenshot support                                                                                     |
| **[Linux Verification Host](docs/EC2-LINUX-VERIFICATION.md)**                  | The CloudFormation stack that confirms the Linux/podman launch path: an SSM-only Ubuntu EC2 host, the launch/verify/tear-down commands, and the faults it deliberately reproduces |
| **[Containment](docs/CONTAINMENT.md)**                                         | The containment boundary: the mount set, the host resources deliberately kept outside it, the disposable container root filesystem, the network boundary, and GitHub as the control plane |
| **[Container Image](docs/CONTAINER.md)**                                       | The `container/` definition: pinned toolchain manifest (worker runtime plus the monitored repos' build/test toolchains), non-root user, entrypoint, and the CI job that builds it and runs the quality gate inside it    |
| **[Extending the Worker](docs/EXTENDING.md)**                                  | Adding Deno/TypeScript commands, editing prompt templates, shell integration                                                                                  |
| **[Private Extensions](docs/PRIVATE-EXTENSIONS.md)**                           | Extending a deployment with software this repository does not ship — installing arbitrary toolchains, configuring them, and directing an agent across them, all from gitignored configuration rather than a fork |
| **[Container Extension](docs/CONTAINER-EXTENSION.md)**                         | The image-side extension point: a private layer built on the standard image for services and toolchains of no use to the general public, with a worked example, the layering contract, the rebuild rule, service supervision, and every failure mode's exact symptom |
| **[Custom Label Prompts](docs/CUSTOM-PROMPTS.md)**                             | The operator-side extension point: mapping a GitHub label to a prompt template that lives outside this repository, with a worked example, the placeholder contract, the trust gate, the read-only container mount, and every failure mode's exact symptom |
| **[Fleet PR babysitter MVP](docs/workflows/fleet-pr-babysitter.md)** | Scan and fix fleet PR conflicts and failing CI with the shared branch lock |
| **[Prompt goals (summary)](docs/PROMPTS.md)**                                  | Goals of each prompt type (issue, planning, question, PR feedback, spelling, CI fix); full prompts are in the repo                                     |
| **[Prompt best-practices checklist](docs/PROMPT-BEST-PRACTICES-CHECKLIST.md)** | The shared rubric for auditing a prompt surface against Anthropic's Claude prompting best-practices guide: 22 checklist rows plus 3 house rows, verdict table, gap-issue template |
| **[Prompt house vocabulary](docs/PROMPT-HOUSE-VOCABULARY.md)**                 | The house form of every term and shared section heading across the prompt set: banned variants, why each form won, and the deliberate exceptions |
| **[Model, Caching & Batching](docs/MODEL-AND-CACHING.md)**                     | Model selection per phase, prompt caching (disk + Claude), why the Batch API was not wired in, token usage tracking, cost estimation                   |
| **[Repo-context Trial](docs/REPO-CONTEXT-TRIAL.md)**                           | Protocol for the Graft and CodeGraph repo-context trial: the candidates, the shared bar, the sequential windows on one host, the exclusion rules, where every figure is read from, why Graphify was dropped, and the per-candidate result tables |
| **[RTK output trial](docs/RTK-OUTPUT-TRIAL.md)**                               | Protocol for the RTK Bash-output trial behind `rtk_output.enabled`: the candidate and how it is wired, the bar, the human-opened window, the comparison rule, where every figure is read from, the security posture, and the comparable tools recorded but not trialled |
| **[brief trial](docs/BRIEF-TRIAL.md)**                                         | Record of the brief trial: the protocol as written, and why brief was removed on analysis before its window opened (Issue #2699) |
| **[TokenEconomizer trial](docs/TOKEN-ECONOMIZER-TRIAL.md)**                    | Protocol for the TokenEconomizer trial (learnings persisted to a repository across runs): the pinned candidate, the trial host, the window, the bar, the comparison rule, the stop rules, where every figure is read from, and the purge list. Status: not started |
| **[Test method trials](docs/TEST-METHOD-TRIALS.md)**                              | Results of two one-off trials: property-based testing (fast-check, Proptest) against plain boundary tables, and a TLA+ model of the review claim lease. Verdicts: use both selectively, adopt nothing by default |
| **[Code Mode experiment](docs/CODE-MODE-EXPERIMENT.md)**                       | Record of the Claude Code Code Mode experiment: why it is blocked for the fleet's `claude -p` runs (the observed warning, two further refusals read from the CLI binary, the version floor), the reproducing command, the bar once feasible, and how a new issue restarts it. Status: blocked |
| **[Codex Budget Sources](docs/CODEX-BUDGET-SOURCES.md)**                       | What the pinned Codex CLI actually exposes about remaining quota, verified against its source: the rollout `token_count` snapshot, explicit exhaustion evidence, subscription vs API-key billing, and what was rejected and why |
| **[Codex subscription auth](docs/CODEX-SUBSCRIPTION-AUTH.md)**                  | Persistent ChatGPT login for unattended Codex runs: where the refreshed auth state survives a container replacement, and the billing guard that withholds `OPENAI_API_KEY` / `CODEX_API_KEY` from a subscription run |
| **[Gemini subscription auth](docs/GEMINI-SUBSCRIPTION-AUTH.md)**                | Persistent Google-account login for unattended Gemini runs: where the login under `GEMINI_CLI_HOME` survives a container replacement, how to seed it, and the billing guard that withholds `GEMINI_API_KEY` / `GOOGLE_API_KEY` from a login run |
| **[Provider parity](docs/PROVIDER-PARITY.md)**                                 | The subscription-only billing policy, shared quota scheduler, scoped usage pauses, multiple Codex credentials, opt-in fallback, and the staged Codex rollout / rollback runbook |
| **[Manager-worker contract](docs/MANAGER-WORKER-CONTRACT.md)**                 | Provider-neutral manager-worker contract: cited current behaviour, target envelope and lifecycle, compatibility matrix, rollout order                  |
| **[Subscription soak](docs/SUBSCRIPTION-SOAK.md)**                             | Restart/soak qualification for subscription providers: automated restart-cycle coverage, the operator-facing observability surface, and the manual soak procedure a release engineer runs before `auto` routing |
| **[Provider feasibility](docs/PROVIDER-FEASIBILITY.md)**                       | Go/no-go per provider, model and role for subscription-only Codex and mixed manager–worker runs, the capability matrix, API-equivalent cost caveats and the read-only `provider-feasibility` smoke test |
| **[GitHub API Optimisation](docs/GH-API-OPTIMISATION.md)**                     | `gh` cache layers, list-then-filter pattern, cross-repo PR prefetch, GraphQL batch path, invalidation rules, per-iteration call telemetry              |
| **[Worker Internals](docs/INTERNALS.md)**                                      | Run loop, issue selection, PR monitoring, milestone/dependency handling — for implementers and contributors                                            |
| **[Troubleshooting](docs/TROUBLESHOOTING.md)**                                 | Common issues and solutions                                                                                                                            |
| **[Lessons learnt](docs/LESSONS-LEARNT.md)**                                   | Unattended, concurrent, self-healing: what was hard and how we addressed it                                                                            |
| **[Escaped regressions](docs/ESCAPED-REGRESSIONS.md)**                         | Optional PR-summary record of why a confirmed regression escaped, and the read-only regression-learning report (no gate)                               |
| **[Incident reviews](docs/INCIDENT-REVIEW.md)**                                | When a significant failure gets a blameless review, how deep, the template and what counts as a preventive action (Issue #5853) |
| **[Spec-Kit Comparison](docs/SPEC-KIT-COMPARISON.md)**                         | Point-in-time assessment of GitHub spec-kit against this workflow: the phase-by-phase mapping, five ideas adopted natively (one since removed by design), five deliberately rejected |
| **[References](docs/REFERENCES.md)**                                           | Credit for the external sources whose ideas are embedded in our prompts and docs (OWASP, the Rust Book, spec-kit, Caveman…), and the list to re-check for new ones |
| **[Security](SECURITY.md)**                                                    | Operator manual: security architecture, configuration, token handling, deployment security, and the implementation reference for every control          |
| **[Threat Model](docs/THREAT-MODEL.md)**                                       | The standalone, design-level model: assets, attacker capabilities per GitHub surface, attack paths, control→code→test traceability, gaps, residual risks |
| **[Idle-task Framework](docs/IDLE-TASK-FRAMEWORK.md)**                         | Operator manual for the idle-task framework: lifecycle, registry, coordination, operator triage/suppression, and how to add a new template             |
| **[Security Scans](docs/SECURITY-SCAN.md)**                                    | Operator manual for the four-phase security scanner: triggers, state files, finding-issue layout, suppression syntax                                   |
| **[Best-Practices Scans](docs/BEST-PRACTICES-SCAN.md)**                        | Operator manual for the bucket-scoped best-practices idle scan: buckets, CI-gate checks, labels, suppression                                           |
| **[Test-Audit Scans](docs/TEST-AUDIT-SCAN.md)**                                | Operator manual for the language-agnostic static test-suite maintainability and coverage-gap audit: the ten audit checks, labels, suppression                                    |
| **[Documentation-Audit Scans](docs/DOCUMENTATION-AUDIT-SCAN.md)**              | Operator manual for the prose-documentation audit: unify PR-summary learnings into the README, prune stale docs, remove comments the code contradicts, the fourteen checks, labels, suppression |
| **[Private-Repo Reference Audit](docs/PRIVATE-REPO-REFERENCE-AUDIT-SCAN.md)**  | Operator manual for the public-repos-only audit that detects direct references to a private `stSoftwareAU` repo: the public-only gate, three checks, labels, remediation |
| **[Duplicated-Knowledge Scans](docs/DUPLICATED-KNOWLEDGE-SCAN.md)**            | Operator manual for the weekly duplicated-knowledge scan: the one-question knowledge test, the deterministic duplicate-block pre-pass, severity, labels, suppression |
| **[Retro Scans](docs/RETRO-SCAN.md)**                                          | Operator manual for the weekly suggestion-only retro: the five evidence-triggered categories, what is out of scope without a transcript, severity, dedup, suppression |
| **[GitHub Actions Audit Scans](docs/GITHUB-ACTIONS-AUDIT-SCAN.md)**            | Operator manual for the weekly workflow-only Actions audit: SHA-pinning, permissions, script injection, pre-filers                                     |
| **[Cloud Deployments with OIDC](docs/CLOUD-OIDC.md)**                          | Deploying to AWS, Google Cloud or Azure without a stored key: workflow template and the trust condition for each provider                              |
| **[Bash-Syntax Audit Scans](docs/BASH-SYNTAX-AUDIT-SCAN.md)**                  | Operator manual for the weekly bash syntax audit: the per-repo `bash -n` + ShellCheck CI gates it verifies, checks, labels, suppression                |
| **[Gate-Skip Drift Scans](docs/GATE-SKIP-DRIFT-SCAN.md)**                      | Operator manual for the weekly gate-skip drift audit: a repo's `quality.sh` skipping a tool its own CI installs and runs, the `container/tools.json` suppression, and the two fixes |
| **[SIMPLE-ON-PURPOSE debt ledger](docs/PONYTAIL-DEBT-SCAN.md)**                | Operator manual for the weekly report-only ledger of every `// SIMPLE-ON-PURPOSE:` marker: path, line, ceiling, upgrade condition, and a flag when `upgrade when` is missing |
| **[Supply-Chain Readiness Scans](docs/SUPPLY-CHAIN-READINESS-SCAN.md)**        | Operator manual for the weekly static supply-chain readiness audit: check catalogue, labels, suppression                                               |
| **[Orphan-Dependency Scans](docs/ORPHAN-DEPS-SCAN.md)**                        | Operator manual for the weekly orphan / unmaintained-dependency audit: signal catalogue, the sanctioned-network exception, labels, suppression         |
| **[Supply-Chain Detection Scan](docs/SUPPLY-CHAIN-DETECTION-SCAN.md)**         | Design and catalogue for the proactive supply-chain compromise detection scan                                                                          |
| **[Supply-Chain Triage](docs/SUPPLY-CHAIN-TRIAGE.md)**                         | Bulk triage and dispatch order for supply-chain findings across the scan templates                                                                     |
| **[Security Remediation Batching](docs/SECURITY-REMEDIATION-BATCHING.md)**     | How security findings are batched into remediation work for worker throughput                                                                          |
| **[GitHub App Identity](docs/GITHUB-APP-IDENTITY.md)** | Moving dependency-update workflows and the worker from shared PATs to a GitHub App: fail-closed managed mode, credential roles, recovery, opt-in, rollback, federation limits and key rotation |
| **[Full-history Secret Scan](docs/FULL-HISTORY-SECRET-SCAN.md)**               | Operator manual for the gitleaks + trufflehog sweep across every branch and tag: the single command, the baseline, and the rotation log that blocks on unrotated leaks |
| **[Supply-chain Gate](docs/SUPPLY-CHAIN-GATE.md)**                             | Operator manual for the CI gate that fails on unpinned actions, unfrozen `deno` invocations, tag-referenced or short-named container bases, permissive Renovate auto-merge or a stale dependency inventory |
| **[Advisory Lifecycle](docs/ADVISORY-LIFECYCLE.md)**                           | Contract for fix-aware dependency advisories (Issue #5717): identity and aliasing, suitable-fix selection under the minimum dependency age, tracking-issue states, and release qualification. Enforced by the `advisory-qualify` gate (`advisory-qualification.yml`, called by `quality.yml` on every non-draft pull request and so covered by the required `gate` check) and the scheduled `advisory-track` tracker in `dependency-audit.yml` |
| **[Whole-tree Security Sweep](docs/SECURITY-TREE-SWEEP.md)**                   | Operator manual for the one-shot worker-scan + semgrep + CodeQL sweep over the entire checkout: sources and coverage, cross-tool dedup, the baseline, triage and filing |
| **Public Export**                                     | Operator manual for `export-public.sh`: the versioned allowlist manifest, the hard-deny gate, the staged brand-new history, and why it never configures a remote or pushes |
| **Public Repository Readiness** | Operator checklist for the public VibeCoder repository: the CI the export ships, every repository setting with its `gh api` command, branding assets, and the licence confirmation. The public README/SECURITY/CONTRIBUTING are authored under [`docs/public/`](docs/public/) |
| **Publish Decision Dossier** | Operator-private Phase 4 go/no-go dossier for plan: one evidenced verdict per condition, the headaches and alternatives, a dated NO-GO/GO line, and `deno task publish-decision-check` which refuses an incomplete GO |
| **[Security analyses & assessments](docs/security/README.md)**                 | Index of the point-in-time security gap analyses, threat models, and assessments (harness gap analysis, Cloudflare coverage, GhostCommit pair)         |
| **[OWASP Top 10 2025 Coverage Matrix](docs/OWASP-TOP-10-2025-COVERAGE-MATRIX.md)** | Which idle-task template covers which OWASP Top 10 2025 category — the point-in-time matrix from plus templates registered since |
| **[Cross-repo Fix](docs/CROSS-REPO-FIX.md)**                                   | Raising a PR in an internal `stSoftwareAU` dependency's own repo: the "can access" classification, PR plumbing, the agent→worker declaration bridge, and release-gating boundaries |
| **[Issue Routing](docs/ISSUE-ROUTING.md)**                                    | Which repository an issue belongs in, the #2592 diagnostic exception, and the `route-issue` command: dry-run, `--resolve-duplicate` and `--part` |
| **[Merge Enforcement](docs/MERGE.md)**                                         | Operator manual for the dual-layer pre-merge gate: required checks, defer-and-retry, read-only default branch                                          |
| **[Release Tagging](docs/RELEASE-TAGGING.md)**                                 | How every merge to `main` is tagged with the next semver: major, minor or patch chosen from the change (the release contract and `container/`), idempotency, concurrency, and the `tool-versions.json` manifest each release ships |
| **[Release Notes](docs/RELEASE-NOTES.md)**                                     | Notes for the releases that change a configuration contract: what moved, the migration, the canary gate, and how to pin and roll back                  |
| **[Human-authored PR Policy](docs/HUMAN-PR-POLICY.md)**                        | What the worker will and will not do to a PR it did not author: the two author lists, inviting it onto your PR, revoking, the blocked-issue nudge, and bot-authored PRs |
| **[Add-repo Onboarding](docs/ADD-REPO.md)**                                    | Onboarding a new repository to the monitored set via an `add-repo:` issue: validation, label/branch-protection sync                                    |
| **Switching Identity**                           | Migrating an existing deployment to a new worker GitHub identity                                                                                       |
| **[CI-failure Issue Log Fetch](docs/ci-failure-issue-log-fetch.md)**           | Automatic root-cause log fetch for issue-mode CI failures: label config, build-reference parsing, and the provider trust boundary                      |
| **[Security-fix Gate Feedback](docs/security-fix-gate-feedback.md)**           | Stating the security-fix evidence contract before the first attempt, and carrying a blocked verdict into the retry through worker run state            |
| **[Review Checklists](docs/review-checklists.md)**                             | The repo-owned, path-scoped `review-checklists.json` that the fleet PR reviewer and the pre-PR verifier apply, read at the base ref (and, for a PR that edits it, its own copy): format, glob rules, and what each failure does |
| **[Diff-scoped Mutation Check (retired)](docs/mutation-check.md)** | Retired by Issue #5095: the worker no longer runs an automatic mutation check at PR completion or on review-fix runs. The page records what it did, what runs instead and the retired `.config.json` keys |
| **[Agent Accountability](docs/AGENT-ACCOUNTABILITY.md)**                       | Gap analysis of the worker's safeguards against an external agent-accountability model                                                                 |
| **[Security Work-stream Parallelism](docs/SECURITY-WORK-STREAM-PARALLELISM-INVESTIGATION.md)** | Investigation: a dedicated security work stream and safe parallelism                                                                   |
| **[Coding Standards](CODING-STANDARDS.md)**                                    | The single source of truth for coding standards: spelling, KISS/DRY, TDD, quality gates, Deno conventions, commit safety, prompt-engineering guidance  |
| **[Design Principles](DESIGN-PRINCIPLES.md)**                                  | Design digest — why each subsystem behaves as it does, each linking its canonical operator manual under `docs/`                                        |
| **[AGENTS.md](AGENTS.md)**                                                     | Thin pointer for AI agents into the one set of human+agent instructions (points at Coding Standards, Design Principles, and the docs above)            |
| **[Contributing](CONTRIBUTING.md)**                                            | How to contribute: branching, commits, quality gate, and PR conventions                                                                                |
| **[Pre-PR CI Audit](docs/pre-pr-ci-audit.md)** | Evidence: which GitHub CI failures and blocking review findings the worker's pre-PR quality stages would have caught, per repo, and how the stages behave on the unattended worker path (Issues #3689, #3717) |

## 🏷️ Supported Labels

VibeCoder uses GitHub labels to control issue processing, workflows, and state
tracking. Many labels are configurable via `.config.json`; the discovery labels
(`top-priority`, `work-on`, `low-priority`) and a few others are **hardwired**
and not overridable — the Config-Key column below marks each. See the
[Configuration Reference](docs/CONFIGURATION.md) for details.

**New here?** Start with **[Label Flows](docs/workflows/label-flows.md)** —
coloured diagrams for grill-me, planning, work tiers, milestones, and
auto-merge (what the code actually does).

### 🔍 Issue Discovery Labels

These labels tell the worker which issues to pick up.

| Label               | Default                                 | Config Key           | Description                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | --------------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Issue labels** | `top-priority` | — (hardwired,) | Issues with this label are scanned first, **fleet-wide**: a `top-priority` issue in any monitored repo is selected before any `work-on` / `low-priority` / `idle-task` issue in any other repo, whatever their [`repo_config.nice`](docs/CONFIGURATION.md#%EF%B8%8F-per-repo-nice-rotation-tier) values — `nice` only orders repos *within* a label tier (Issue #1063). Add `top-priority` to a new issue to trigger highest-priority processing. Hardwired since — the retired `issue_labels` key is no longer accepted. |
| **Work-on** | `work-on` | — (hardwired,) | Signals the worker to pick up an issue **not** created by an allowed author. Only an allowed author can add this label (verified via the GitHub timeline API). Hardwired since — the retired `work_on_label` key is no longer accepted. |
| **Low-priority** | `low-priority` | — (hardwired,) | Backlog work — selected only when **no** eligible `top-priority` or `work-on` candidate exists in **any** scanned repo. Only an allowed author can add this label. The full priority order is `top-priority` > `work-on` > `low-priority` > `idle-task`. Only `idle-task` is self-appliable by the Vibe Coder. Hardwired since. Both this tier and `idle-task` are also **skipped while the weekly Claude quota will not last** — see [Weekly Claude quota pace gate](docs/workflows/issue-processing.md#-weekly-claude-quota-pace-gate-tiers-3-and-4). See [Issue selection priority](docs/workflows/issue-processing.md#-issue-selection-priority). |
| **Ignore open PRs** | `ignore-open-prs`                       | —                    | Bypasses the default behaviour of skipping repositories with open PRs. Only effective when added by an allowed author.                                                                                                                                                                                                                                                                                                 |

### 🔄 Workflow Labels

These labels trigger specific workflows instead of (or before) implementation.

| Label                  | Default              | Config Key                 | Description                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------- | -------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Grill-me**           | `grill-me`           | `grill_me_label`           | **Default** up-front alignment: rounds of questions with `needs-human` turn-taking, then a Ready recommendation. Prefer this over jumping straight to `work-on` — almost every issue can be misunderstood. You apply `planning` or a work-tier label yourself. See [Label Flows](docs/workflows/label-flows.md) and [Grill-me](docs/workflows/grill-me.md).                                                                 |
| **Quorum**             | `quorum`             | `quorum_label`             | Runs a plan-off **before** planning: two agents draft a plan for the issue independently, a third judges the anonymised drafts, and the worker posts the winner with the runner-up and the judge's reasoning attached in collapsed sections. Human-applied only — the worker can never self-apply it. On completion it removes `quorum` and adds `needs-human`; you pick the next phase. See [Quorum](docs/QUORUM.md) and [Label Flows](docs/workflows/label-flows.md). |
| **Planning**           | `planning`           | `planning_label`           | Instructs the worker to break down the issue into sub-issues and task plans instead of implementing code directly. The label is automatically removed after processing.                                                                                                                                                                                                                      |
| **Refine issue**       | `refine-issue`       | `refine_issue_label`       | Triggers collaborative issue refinement — the worker updates the issue title and body based on your feedback comments. The label is automatically removed after processing. Add it again to continue refining.                                                                                                                                                                               |
| **Question** | `question` | `question_label` | Marks the issue as a question to be answered rather than implemented. The worker reads the issue and comments, posts an answer, removes `question`, and adds `needs-human` to mark it as the user's turn. Add `question` again to ask a follow-up. |
| **Merge conflict** | `merge-conflict` | — (hardwired) | Applied by the worker to an open PR whose branch conflicts with its base, so the stuck queue is visible at a glance instead of buried in per-pass logs. The Priority 1.61 conflict pass then merges the base in for real — both sides' changes survive, never a side-pick, and the two bounded carve-outs (dependency versions, and an issue that explicitly supersedes the other side's) are evidenced and named on the PR — runs the repository's fast local checks on the packages the merge touched before it pushes (a milestone branch runs its type-check gate instead), and pushes. The label is removed once the PR merges cleanly again; after three failed attempts — one shared tally spent across every pass that works the PR (Issue #2996) — the worker **abandons and restarts** — it closes the PR with an explanatory comment and re-queues its originating issue so a fresh PR is raised off the base branch's current tip, never off the abandoned branch. There is no cap on how many times this happens: every exhaustion of the merge-conflict attempt budget closes the PR and re-queues the issue again, however many times it has already been restarted, and `needs-human` is never applied just because the restart budget was spent. A restart that is declined for another reason — a trusted restart claim naming this very PR, an unverifiable restart claim, or the issue having another open PR of its own — is logged and left for the next pass, not escalated either; abandon-and-restart never hands an issue to a human on any decline (Issue #3032). Every attempt ends visibly — merged, failed, or disrupted — and an attempt disrupted before it concluded is re-attempted rather than counted, with its own 3-disruption bound. |
| **Merge fallback** | `merge-fallback` | — (hardwired) | Applied by the worker, with `bug`, to the issue it files **in VibeCoder** when a merge conflict **falls back**: a fallback is a worker failure, never a new issue in the repository the conflict was in (Issue #4456). One issue per cause — a repeat is appended as a comment. The exception: a fallback whose runs all found that the check failed, then passed on the same tree, files nothing and is only recorded in the host's self-heal log (Issue #6334). For a public source the record names the target, the conflicted files, the agent runs' analyses, each run's per-stage timings and host, how far behind the base the branch was and what was closed or reverted; for a private source it names none of that repository, only the hosts, timings, each run's conclusion and how far behind. A conflicting PR with no originating issue is never closed and redone through a new issue: it stays open and the ladder keeps working it. See [Merge-conflict resolution](docs/workflows/merge-conflicts.md#-every-fallback-is-flagged). |
| **Needs human** | `needs-human` | `needs_human_label` | Applied by the worker when it hits an unrecoverable blocker (e.g. a change that needs the `workflow` OAuth scope) **or when the clarity-assessment phase determines the issue is unclear**. The worker posts a comment explaining what a human must do next, then skips the issue on every subsequent scan until the label is removed. This is the worker's **only** escalation label — see [Worker escalation policy](#-worker-escalation-policy-needs-human) below. |
| **Backtesting** | `backtesting` | — (hardwired) | Routes empirical research, reconstructed score history and private-data validation to the dedicated backtesting fleet. It is a routing label, not a priority tier: discovery never selects a `backtesting` issue and promotion never lifts one, at any priority (`top-priority` included), and the claim-time label re-check refuses a claim on it. To have this fleet do code-only work, use `work-on` instead (an issue carrying both is treated as backtesting and skipped). |

> **📝 Note:** The `top-priority` label is **human-only** — the worker never
> self-applies it. It is the primary human scheduling signal for issue discovery
> (see above). The worker escalates via `needs-human` instead.

### 🤝 Worker escalation policy (`needs-human`)

When the worker cannot complete an issue autonomously — for example a change
requires the `workflow` OAuth scope it does not hold, needs credentials only a
human can grant, or depends on a product decision — it escalates rather than
looping:

1. Adds the `needs-human` label (creating it if it does not already exist).
2. Posts a comment explaining what was attempted, why it could not complete, and
   exactly what a human needs to do next.
3. Stops work on the issue — it does not retry the same failing step.

The worker **never** self-applies the reserved workflow labels (`top-priority`,
`work-on`, `low-priority`, `failed`, `failed-once`, `refine-issue`, `planning`,
`question`, `best-model`) — these are managed by humans. The canonical
pickup-priority order is
`top-priority` > `work-on` > `low-priority` > `idle-task`, all meaning
_work on this issue_ and differing only in priority; **only `idle-task` is
self-appliable by the Vibe Coder**. After `top-priority`, leftovers that
finish a started, fleet-viable milestone are lifted before `work-on`
(Issue #2009) so a long-lived milestone branch is merged before another
is opened. The worker can nonetheless schedule its
**own auto-filed diagnostics** without a label — provenance, not a label,
makes them claimable, one at a time, audited and announced
(tier 2b, Issue #505). See
[Issue selection priority](docs/workflows/issue-processing.md#-issue-selection-priority)
for the full ordering.

To release an escalated issue back to the worker, remove the `needs-human` label
once the blocker has been resolved.

### 📊 State Tracking Labels

The worker applies these labels automatically to track issue state. You can also
remove them manually to change the workflow.

| Label                   | Default               | Config Key                  | Description                                                                                                                                 |
| ----------------------- | --------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Failed once**         | `failed-once`         | `failed_once_label`         | Applied after the first non-transient processing failure — coding, planning and question runs alike (Issue #1949). The issue is unassigned and automatically retried on the next scan. Transient infrastructure consumes no attempt — account state (rate/usage limit, out of credit, interruption, scheduled release, deadline-bound timeout) and host state (OOM, full disk, worker crash, missing tools, external kill). A coding run that dies in the `setup` phase, or on a recognised host fault, is released unlabelled and consumes no attempt either (Issue #2954). |
| **Failed**              | `failed`              | `failed_label`              | Retired (Issue #4158): the worker never applies it, because an assigned issue is never parked. A repeat failure keeps `failed-once` and is retried after the escalating cooldown. A leftover `failed` is stripped on the next scan. |
| **Needs screenshot**    | `needs-screenshot`    | — (hardwired)               | Applied when a previous attempt lacked screenshot evidence. Injects explicit screenshot instructions into the retry attempt. Hardwired — no config key.                |
| **Documentation**       | `documentation`       | — (hardwired)               | Marks an issue as documentation-related. Hardwired — no config key.                                                                                                    |

### 🎨 Content Labels and Fleet Colours

Scans classify their findings with **content labels** — the `severity:*` ramp,
the `confidence:*` ramp, the `lang:*` buckets, and one category label per scan
(`security`, `best-practices`, `test-audit`, …). Unlike the workflow labels
above, these are not seeded at onboarding: a repo grows `severity:critical` the
first time a scan files a critical finding there.

Their colours come from **one canonical table**, so the ramp means the same
thing in every repo the fleet touches:

| Family         | Colours (high → low)                                                  |
| -------------- | --------------------------------------------------------------------- |
| `severity:*`   | `critical` red → `high` orange → `medium` yellow → `low` green         |
| `confidence:*` | `high` green → `medium` yellow → `low` pale green                      |
| `lang:*`       | Each language's own brand colour (`lang:rust` rust-orange, …)          |

The table lives in
[`content_label_definitions.ts`](worker/deno/setup/content_label_definitions.ts)
beside the workflow labels in
[`label_definitions.ts`](worker/deno/setup/label_definitions.ts); the two join
into `ALL_LABEL_DEFINITIONS`, which `ensureLabelExists` resolves every colour
from. Repos that drifted before the table existed are repaired by:

```bash
deno run -A worker/deno/setup/setup_cli.ts label-colour-reconcile --dry-run
deno run -A worker/deno/setup/setup_cli.ts label-colour-reconcile
```

The reconcile pass only repaints labels the table **names**, and never creates
one — a label you added to your own repo is left exactly as you set it.

### 📊 Work Prioritisation

The worker processes work in a fixed priority order: in-flight PR maintenance
first (feedback, spelling/CI fixes, branch updates, merge-conflict resolution,
CI nudges, auto-merge,
issue closure, closed-PR recovery, milestone completion and branch sync), then
non-coding workflows (refinement, grill-me, quorum, planning, questions), then
new issues (globally oldest across repos), with `low-priority` last. The
canonical ordered list with fractional priorities is the table in
[Workflows](docs/workflows/README.md) (mirrored as a diagram in the
[Usage Guide](docs/USAGE.md#-work-prioritisation-order)); the dispatch table in
`worker/deno/lib/run_core.ts` is the source of truth.

## 🔒 Security

- Only issues from **allowed authors** with **configured labels** are processed
- PR feedback requires explicit approval (thumbs up) from non-authorised
  commenters
- Bot accounts are **opt-in** for security
- The `work-on` label is verified via the GitHub timeline API

For the full security model, see [SECURITY.md](SECURITY.md).

## ⚖️ Disclaimer

- **No claim of novelty.** This approach (automated issue-to-PR workers,
  AI-assisted coding) is not original to this project. Others have built similar
  systems; this repo is one implementation.
- **Use at your own risk.** The software is intended for use on repositories you
  own or are authorised to use, in accordance with GitHub’s terms of service and
  applicable law. Misuse (e.g. using the worker to target repos or systems you
  are not authorised to modify) is not condoned. You are responsible for your
  own use and for ensuring compliance with all applicable terms and laws.
- **Warranty and liability.** The project is offered under the
  [Apache License 2.0](LICENSE), which disclaims warranties and limits
  liability. See the [LICENSE](LICENSE) file for the full terms.

_This disclaimer is for clarity only and does not replace professional legal
advice. If you have concerns about liability or misuse, consider consulting a
lawyer._

## 📄 License

Apache-2.0
