# 📦 Deployment Guide

This document covers installation, background service setup, and screenshot
support. For a quick overview, see the [main README](../README.md).

A deployed host is an **unattended appliance**: `git clone` → configure
credentials and repos → `./run.sh` (or `run.ps1`), and from then on the machine
runs itself and is steered entirely through GitHub. See
[Containment](CONTAINMENT.md) for what the worker can and cannot reach.

## 📋 Table of Contents

- [Requirements](#-requirements)
- [Host Rust executable](#host-rust-executable)
- [Run mode: container only](#-run-mode-container-only)
- [Verifying the Linux/podman path](#-verifying-the-linuxpodman-path)
- [Upgrading an existing host — the hard cutover](#-upgrading-an-existing-host--the-hard-cutover)
- [Keeping a host up to date: dynamic or frozen](#-keeping-a-host-up-to-date-dynamic-or-frozen)
- [Installation](#-installation)
- [Initial Setup](#-initial-setup)
  - [Interactive install offer](#interactive-install-offer)
- [LaunchAgent Setup (macOS)](#-launchagent-setup-macos)
- [Running as a Background Service](#-running-as-a-background-service)
  - [Using cron](#-recommended-using-cron-5-minute-intervals)
  - [Using systemd (Linux)](#-using-systemd-linux)
  - [Using launchd (macOS)](#-using-launchd-macos)
  - [Using Task Scheduler (Windows)](#-using-task-scheduler-windows)
- [Changing `container_tools` forces an image rebuild](#-changing-container_tools-forces-an-image-rebuild)
- [Logs](#-logs)
- [Screenshot Support Setup](#-screenshot-support-setup)
  - [Screenshot Upload Configuration](#%EF%B8%8F-screenshot-upload-configuration)

## 📋 Requirements

The worker runs inside the container image — container is the only run mode
(Issue #4) — so every host needs a **container runtime** and the **launcher**,
plus the build prerequisites for the host Rust executable. See
[Run mode](#-run-mode-container-only) below.

**Container runtime — one per platform:**

| Platform | Runtime the launcher probes                                                                                            |
| -------- | ---------------------------------------------------------------------------------------------------------------------- |
| macOS    | Apple container ([`container`](https://github.com/apple/container))                                                    |
| Linux    | [Docker](https://docs.docker.com/get-docker/), then [Podman](https://podman.io/docs/installation)                      |
| Windows  | [Docker](https://docs.docker.com/desktop/install/windows-install/), then [Podman](https://podman.io/docs/installation) |

Presence is not availability: each candidate is validated with a read-only
probe, so a binary whose daemon is unreachable is reported unavailable.
**Container mode never falls back to the host** — with no supported runtime,
`run.sh` / `run.ps1` exit non-zero naming the platform, every runtime probed and
how to install one. There is no host mode to fall back to (Issue #4).

**Installing it by hand is one option, not the only one.** Run `./setup.sh`
(`.\setup.ps1` on Windows) in a terminal and it offers to install and start the
runtime for you — Homebrew on macOS, apt on Debian/Ubuntu, winget on Windows —
with the exact commands shown before they run. See
[Interactive install offer](#interactive-install-offer) below for what is
offered, what never is, and what happens when you decline.

**Launcher:**

- [Deno](https://deno.com/) 2+ — it computes the launch plan and the
  content-derived image reference.
- `bash` on macOS/Linux for `run.sh`, or
  [PowerShell](https://learn.microsoft.com/powershell/) (Windows PowerShell 5.1
  or `pwsh` 7) for `run.ps1` on Windows.
- Python 3.11+ for the host executable installer, including its version check.
  The installer uses the standard library and starts no Deno process.
- The Rust pin from `container/tools.json` (`rustc` and Cargo) and a C linker
  when the host executable needs building. A matching installed executable needs
  none of these build tools.

**One-time setup only** — `./setup.sh` (`.\setup.ps1` on Windows,) writes
`.config.json`, provisions credentials and syncs labels and branch protection
across the monitored repos, so it also needs [Git](https://git-scm.com/) and an
authenticated [GitHub CLI](https://cli.github.com/) on the host. Its
prerequisite probe is split to match containment: in container mode `git`, `gh`,
`deno` **and a working container runtime with a built-or-buildable worker
image** are host-fatal, while the coding-agent CLI, `jq` and `timeout` are
reported for information only by the existing setup probe. The host executable's
build prerequisites are host-fatal too (Issue #6364): Python 3.11+, rustup or a
`rustc` that is the pin in `container/tools.json`, and a C linker (`cc`, `gcc`
or `clang`). On Windows the linker follows the Rust host the installer builds
with: a `rustc` that already is the pin keeps its own host, otherwise rustup's
default host applies (MSVC for the winget rustup). An MSVC host needs the Visual
Studio C++ build tools whatever else is on `PATH`, and only a GNU host takes
`gcc` or `clang`. The probe looks where the installer does: every matching
Python on `PATH` (on Windows with each `PATHEXT` extension, so a pyenv-win
`python.bat` counts), so an older one listed first is passed over, and rustup
and `rustc` on `PATH` and then in `$CARGO_HOME/bin` (else `~/.cargo/bin`). On
Windows it asks for Python with the installer's own controls, so it neither
installs a runtime nor passes on a dry run. Where a package manager has a clean
package, setup offers it like any other prerequisite:

| Prerequisite | macOS                                   | Linux (apt)                          | Windows (winget)                   |
| ------------ | --------------------------------------- | ------------------------------------ | ---------------------------------- |
| Python 3.11+ | `brew install python@3.13`              | `apt-get install python3`            | `Python.Python.3.13`               |
| rustup       | manual ([rustup.rs](https://rustup.rs)) | `apt-get install --no-remove rustup` | `Rustlang.Rustup`                  |
| C linker     | manual (`xcode-select --install`)       | `apt-get install gcc`                | manual (Visual Studio Build Tools) |

Homebrew's `rustup` is keg-only, so it would not be on `PATH`. Debian's `rustup`
conflicts with the distribution's `rustc` and `cargo`, so the plan passes
`--no-remove` and apt stops rather than removing them; such a host either
already has the pin or needs rustup installed by hand. Once the probe passes,
setup runs the installer wrapper once, so the program is built and installed at
the `container/vibecoder/Cargo.toml` version before the first launch. On Windows
it runs the wrapper under `pwsh` when that is on `PATH`, else Windows
PowerShell, as `run.ps1` does, since the two keep separate execution policies.
Both PATH searches count a Microsoft Store app execution alias (a Store Python's
`py.exe` or a Store `pwsh.exe`), as `Get-Command` does. A second setup run finds
that version and builds nothing. A failed build stops setup with the installer's
reason.

Everything the _worker_ uses — the coding-agent CLI, `git`, `gh`, `jq`,
coreutils `timeout`, Playwright with headless Chromium, and the monitored
repositories' build and test toolchains — is baked into the image and pinned
there. Install only the launcher and host-build prerequisites above on the host;
see [Container Image](CONTAINER.md) and [Containment](CONTAINMENT.md).

## Host Rust executable

Before the early log-directory and run-mode commands, the launchers compare
`$VIBE_STATE_DIR/bin/vibecoder --version` (`vibecoder.exe` on Windows) with
`container/vibecoder/Cargo.toml`. The default state directory is `~/.vibe-coder`
(the user profile on Windows). A matching version starts without invoking Cargo.
Missing, older and newer versions all build first, so a rollback rebuilds too.
They compare again after checkout update to install any newly required version
before subsequent commands.

Both installer wrappers run `infra/host/ensure_vibecoder.py` with Python 3.11+
in isolated mode, using the standard-library TOML parser. Each wrapper takes the
first interpreter on `PATH` that is 3.11 or newer, so an older system Python
listed first is passed over. Bash looks at every `python3` and then `python3.14`
to `python3.11`; PowerShell searches `py -3`, `python`, then `python3` on
Windows, and `python3`, `python`, then `py -3` elsewhere. PowerShell sets the
manager's automatic-install control to false and removes legacy
install-on-demand and dry-run overrides. Python is required even when the
installed version matches. Missing Python reports the prerequisite and preserves
the executable. The installer starts no Deno process; the remaining host
commands still require Deno.

The host build uses the Rust pinned in `container/tools.json`. When the selected
`rustc` and Cargo are the pin, it builds with them. When they are another
version or missing and `rustup` is on the search path, the installer runs
`rustup toolchain install <pin> --profile minimal --no-self-update` and builds
with that toolchain's own Cargo and rustc (`rustup which --toolchain
<pin>`,
with `RUSTC` set), so another `rustc` earlier on the search path is never used
(Issue #6363). The host's default toolchain is left as it was: on a host with
none, the default that `rustup toolchain install` sets is cleared again with
`rustup default none`. A failed toolchain install reports rustup's cause through
the same redaction and leaves the installed program as it was. Without rustup,
the build stops and names what to install: select the pinned Rust, or install
rustup, and install a C linker (Command Line Tools on macOS, GCC/Clang on Linux,
or the matching Microsoft/GNU build tools on Windows), then retry the launcher.
A matching installed program starts none of rustup, rustc or Cargo. The
installer appends rustup's default location, `$CARGO_HOME/bin` (else
`~/.cargo/bin`), to the `PATH` it searches, after the caller's own entries, so a
rustup toolchain is found under cron, launchd, systemd and Task Scheduler.

The build uses `--release --locked` in a private staging directory beside the
installed executable. Its `--version` must match before an atomic file
replacement. The executable itself records the installed version; there is no
separate version file to get ahead of a failed installation. Build, validation
and replacement failures report the cause and leave the previous executable in
place. Such a failure warns on stderr before the checkout update, and the
launcher goes on with the program already installed, so a host whose new version
does not build can still receive a fix through the update. The launchers' own
commands run the program from `log-dir` on (Issue #6365), so a failed recheck
after the update stops the launch with exit 1 and the installer's cause,
recorded in `run_core.log`. Since Issue #6364, setup checks for Python, rustup
or the pinned Rust, and a C linker, and installs the ones its package manager
carries; the host installer then fetches the pinned toolchain through rustup.
With no usable program before the update (none installed, or one that predates
`log-dir`), the launch stops at `log-dir`, naming it and the cause. `loop.sh`
and `loop.ps1` install the program through the same wrapper before their first
Rust command, keep an installed one when the install fails, and fall back loudly
to `~/logs` when `log-dir` cannot answer. The Python installer and TypeScript CI
gate use strict TOML parsers and shared test fixtures for package names, TOML
quoting, duplicate keys and stable versions.

Bootstrap diagnostics mask URL credentials and long encoded or line-wrapped runs
before stderr. A credential label counts only where it introduces a value: an
assignment (`=` or `:` after the label, which may be quoted, emphasised,
backticked or angle-bracketed), a flag whose name holds the word
(`--token value`, `--registry-token value`, `--authtoken value`, also inside
backticks or quotes) or an auth scheme (`Bearer value`,
`Authorization: Basic value`, or `Basic` before an encoded value). A word inside
a path or prose, such as `/secret/target`, `My Secret Files` or `basic crate`,
is not one. Everything from such a label to the next Cargo or rustc message line
(`error:`, `warning:`, `note:`, `help:`, `Caused by:`) is masked, and a quoted
value stays masked to its closing quote even across a line that looks like a
message. That holds when the quote opens on a later line or after a later label,
and an escaped quote (`\"`, or `''` and `'\''` in single quotes) does not close
it. So the build-failure cause after a credential-like checkout path stays
readable, on the same line or a later one; the path itself may be masked as a
long run. This deliberately masks some benign diagnostic text too, without
needing the worker's Deno redactor. The helper emits UTF-8 paths and
diagnostics, and PowerShell decodes its output as UTF-8 even with a legacy
Windows console code page.

```mermaid
flowchart LR
    S[Launcher starts] --> P[Python bootstrap: no Deno]
    P --> V{Installed version matches?}
    V -->|yes| L[Continue launch]
    V -->|no| B[Build in staging with pinned Rust]
    B --> T[Validate version]
    T --> I[Replace executable atomically]
    I --> L
    L --> E[Early commands]
    E --> C[Checkout update]
    C --> R[Recheck version before remaining commands]
    B -->|failure| F[Preserve installed executable]
    T -->|failure| F
    I -->|failure| F
    F -->|before checkout update: warn, keep the installed one| E
    F -->|after checkout update| X[Stop the launch: exit 1]
```

### Host migration order and remaining Deno starts

Setup's prerequisite support for the host build (Python 3.11+, the pinned Rust
compiler and Cargo, and a C linker) landed with Issue #6364, ahead of the first
host command that requires Rust, rather than waiting for the whole of Issue
#6240, which itself depends on Issue #6238. The rest of setup's migration stays
in Issue #6240.

The following Deno starts remain in `run.sh`. `log-dir` moved first (Issue
#6365), `run-mode` second (Issue #6367) and `release-notice` third (Issue
#6369): the launchers start `vibecoder log-dir`, `vibecoder run-mode` and
`vibecoder release-notice`, `setup.sh` and `setup.ps1` start the installed
`vibecoder run-mode` for their best-effort work-directory reminder, and
`mod.ts log-dir`, `mod.ts run-mode` and `mod.ts release-notice` stay as calls to
the same program for a caller started with `--allow-run`. A Deno started with
only `--allow-env --allow-read`, as the launchers before those issues started
`log-dir` and `run-mode`, cannot start the program, so that command line now
fails with a message naming the command and `--allow-run`. Supervisors resolve
the directory once at start, so a running one is not affected. `upgrade` and
setup's update-mode step ask the same program for the newest release and how the
pin compares (`vibecoder release-check`). `container-restart-backoff` is still
started through Deno, but it asks `vibecoder container-restart-backoff` for the
outcome, the backoff, the streak's escalation plan and the state file (Issue
#6580), and the program writes each outcome's self-heal events (Issue #6589) and
keeps the escalation's books (Issue #6590), so a start of it needs
`--allow-run`, as the launchers already give it. Its crash channel, host failure
hook and launcher starts move next (Issues #6591 and #6592). Each command moves
in the issue's prescribed two-PR sequence:

| Port order         | Remaining starts                                                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1                  | `container-restart-backoff`, `container-reap` (stale cleanup, watchdog check and termination), `container-image-prune`, `container-store-prune`, `container-store-usage`, `reclaim-host-caches` |
| 2                  | `container-egress-probe`, `container-build-heal`                                                                                                                                                |
| 3                  | `worker-checkout-update`, `upgrade` (the configuration-only path before installation)                                                                                                           |
| 4                  | `container-launch-plan`                                                                                                                                                                         |
| Direct entry point | `worker/deno/apple_egress_launch_main.ts`, started for Apple's egress helper                                                                                                                    |

The direct Apple entry point must also be replaced before the launcher is
Deno-free. `container-launch-plan` remains the last command port and requires
fixture parity and the capability security evaluation.

## 🧭 Run mode: container only

Containment is mandatory (Issue #4): the worker has one run mode, `container`,
and the `run_mode` setting (documented in
[Configuration](CONFIGURATION.md#-run-mode)) exists only so a configuration can
be checked, not so a host can choose otherwise.

| Mode        | How it is selected           | Where the worker runs                                                          |
| ----------- | ---------------------------- | ------------------------------------------------------------------------------ |
| `container` | the default — nothing to set | inside the Vibe Coder image, behind the [containment boundary](CONTAINMENT.md) |

Three rules go with it:

- **`VIBE_RUN_MODE` wins over `.config.json`, which wins over the default**;
  either may name `container` explicitly. An unrecognised value fails loudly
  naming the only mode.
- **The removed modes fail loud.** Two host-mode opt-ins once existed — `native`
  and the macOS `seatbelt` profile — and both sat outside the boundary. A
  configuration that still names one is refused with the removal explained
  (Issue #4); it is never coerced into a container run the operator did not know
  they were getting.
- **There is no auto-fallback.** A missing container runtime is a loud non-zero
  exit — there is no host path to fall back to. A repository whose build
  genuinely needs a container runtime of its own cannot be served from inside
  the worker container: `container_launch.ts` refuses runtime-socket mounts and
  `--privileged` by design, and the answer is to change the build, not to run
  the worker on the host.

```mermaid
flowchart TD
    L["run.sh / run.ps1"] --> M{"run_mode<br/>(VIBE_RUN_MODE → .config.json → container)"}
    M -->|"native / seatbelt (removed, Issue #4)"| X1["❌ exit non-zero<br/>removal explained"]
    M -->|"container"| R{"supported runtime<br/>available?"}
    R -->|yes| C["🐳 worker in the image<br/>least-privilege mounts"]
    R -->|no| X["❌ exit non-zero<br/>no host fallback"]
    style C fill:#2d6a4f,stroke:#1b4332,color:#fff
    style X fill:#c9184a,stroke:#800f2f,color:#fff
    style X1 fill:#c9184a,stroke:#800f2f,color:#fff
```

## 🐧 Verifying the Linux/podman path

The Linux branch of that probe — Docker, then Podman — is confirmed on a
disposable EC2 host, because the maintainer develops on macOS. One
CloudFormation stack
([`infra/cloudformation/linux-verification-host.yaml`](../infra/cloudformation/linux-verification-host.yaml))
launches an Ubuntu instance reachable only through SSM Session Manager, with the
host prerequisites installed and an auto-stop timer. The launch, verification
and tear-down commands are in
[Linux Verification Host](EC2-LINUX-VERIFICATION.md).

## 🚚 Upgrading an existing host — the hard cutover

Container mode became the default in, and it is a hard cutover: an existing host
that updates to this version and stays on the default **will not run the worker
at all until a supported container runtime is installed and healthy** —
container mode never falls back to running on the host, by design (a missing
runtime fails loudly rather than degrading). A host that must keep running
natively opts in explicitly with `run_mode` instead of relying on a fallback
that does not exist.

Before updating an existing host:

1. Install the runtime for the platform from the table above, and start it
   (`container system start`, the Docker daemon, or `podman machine start`) — or
   run `./setup.sh` in a terminal and accept the offer to do both for you.
2. Confirm the launcher can see it:

   ```bash
   deno run --allow-run --allow-env worker/deno/mod.ts container-runtime-detect
   ```

3. Then update the checkout. The first run builds the image, which takes several
   minutes; subsequent runs reuse it until the container definition changes.

Nothing else about an existing deployment changes: the same cron, launchd,
systemd or Task Scheduler entry keeps invoking the same launcher, and
`$WORK_DIR`, the host log directory, `.config.json` and the credential directory
stay where they are — they are exactly the paths mounted into the container.

## 🧊 Keeping a host up to date: dynamic or frozen

How a deployed host takes new versions is a configuration decision, not a manual
routine. A host can run **dynamic**: every launch updates the worker checkout to
the tip of the default branch and the tools follow the latest eligible releases,
so a host needs no per-machine version upkeep at all. That is what an existing
`.config.json` with no `update_mode` key loads as, and it is the deliberate
opt-in answer at setup (Issue #692).

Setting up a **new** host offers **frozen** as the default answer, pinned to the
latest release and the tool versions that release recorded. A host that must
reproduce a known state runs frozen: it is held at `pinned_ref` — a
[release tag](RELEASE-TAGGING.md) or a commit SHA — with exact
`pinned_tool_versions` for `claude`, `gh` and `deno`, and new releases never
move it.

So there are **three** answers to "how does this host take new versions", not
two:

| Answer                          | What it does                                                                                                                                     | Upkeep                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| **Dynamic**                     | Every launch tracks the tip of the default branch and installs the latest eligible `claude`, `gh` and `deno`                                     | None — nobody edits a version on that host, ever                                         |
| **Frozen + `./run.sh upgrade`** | Held at the pinned release until someone runs one command, which moves `pinned_ref` and all three `pinned_tool_versions` onto the newest release | Deliberate steps: each launch says when a newer release exists, and the upgrade takes it |
| **Frozen + a hand-edited pin**  | Held at whatever ref you write in `.config.json` — an older release, a commit SHA, or one tool version on its own                                | The same edit-and-relaunch, for the pin the upgrade command would not choose             |

No re-run of setup is needed for any of them, and the upgrade command installs
nothing itself: it writes the pins, and the next launch installs exactly what
they name.

- The prompts setup asks, in order, and what a non-interactive run does:
  [Setup — update mode](SETUP.md#update-mode-dynamic-or-frozen).
- The loop end to end — the notice, the command, the next launch:
  [Configuration — The upgrade loop](CONFIGURATION.md#the-upgrade-loop).
- The field names, accepted values, worked examples for both modes, how to
  choose a pin, what `./run.sh upgrade` writes, how to hand-edit one, and how it
  differs from `VIBE_SKIP_CHECKOUT_UPDATE`:
  [Configuration — Update Mode](CONFIGURATION.md#-update-mode).

## 📥 Installation

> **📝 Note:** For the full setup manual — what the automated setup does phase
> by phase, and the from-scratch manual path on macOS, Linux and Windows — see
> the [Setup Guide](SETUP.md). This document owns what happens _after_ setup:
> background services, logs and screenshot support.

```bash
# Clone the repository
gh repo clone <your-org>/VibeCoder
cd VibeCoder

# Configure via environment variables
VIBE_ALLOWED_AUTHOR=myusername \
VIBE_REPOS="myorg/repo1,myorg/repo2" \
./setup.sh

# Run (for testing)
./run.sh
```

> **📝 Note:** Scripts are committed with executable permissions, so no `chmod`
> is required after cloning.

### The worker needs its own dedicated clone

The clone the worker runs from is an **appliance checkout, not a workspace**:
the bootstrap prelude runs
`git fetch && git checkout <default> && git reset --hard origin/<default> &&
git clean -fd`
against it on **every cycle** (`<default>` is the checkout's own default branch,
read from `origin/HEAD` — no branch name is assumed). Anything uncommitted is
the reset's enemy, in both directions:

- While the tree is dirty or parked on a feature branch, the reset fails, the
  worker exits, and the host silently crash-loops — observed live as an hour of
  74-byte worker logs while an operator's coding session occupied the checkout.
- The moment the tree is clean, the reset **succeeds**: the checkout is yanked
  onto `Develop` and `git clean -fd` deletes every untracked file — silently
  destroying interactive work. Since Issue #1443 a scoped `git clean -ffdx`
  follows it, so an ignored `node_modules/`, `.venv/` or `target/` in that
  checkout goes too.

So: never point the worker at a clone you also develop in. Give it its own
directory (e.g. `~/vibe-coder-runtime`) and do interactive work elsewhere —
`git worktree` is a cheap way to keep development trees out of the appliance
clone's way. When the bootstrap does hit this collision it now names it in the
failure ("looks like an active development tree"), and after three consecutive
failures spanning at least fifteen minutes it fires the operator's
`callbacks.host_failure` hook once, so an unattended host's absence reaches
whoever runs that host — see
[Host-Side Checkout Update](CONFIGURATION.md#-host-side-checkout-update).
Nothing is filed on GitHub (Issue #2110).

## 🏁 Initial Setup

Before running the worker, configure it with your GitHub username and
repositories using environment variables:

> **📝 Note:** The [Setup Guide](SETUP.md) explains each phase of this run — and
> how to reach the same end state entirely by hand if you would rather not run
> the script at all.

```bash
VIBE_ALLOWED_AUTHOR=myusername \
VIBE_PR_REVIEWER=myusername \
VIBE_REPOS="myorg/repo1,myorg/repo2" \
./setup.sh
```

The Vibe Coder is designed to run on unattended machines. All interactions
happen via GitHub issues and PRs — the system never waits on any UI interaction.
Configuration is driven by `VIBE_*` environment variables; when you run
`./setup.sh` in a terminal, it may optionally prompt for service-account paths
(SSH key and gh config directory). In non-interactive environments (e.g. CI),
setup runs without prompts.

**Optional: Service account authentication (SSH + gh auth)**

If you want the Vibe Coder to authenticate as a service account instead of your
personal GitHub user, run `./setup.sh` in a terminal and answer the prompts for
SSH key path and gh config directory, or edit `.config.json` directly:

```json
{
  "ssh_key_path": "~/.ssh/stsvcbot_ed25519",
  "gh_config_dir": "~/.config/gh-vibe"
}
```

See the
[Configuration Reference](CONFIGURATION.md#-service-account-authentication-ssh--gh-auth)
for details on generating the SSH key and setting up the gh config dir.

The setup script's prerequisite probe matches containment — container is the
only run mode (Issue #4), and the report names it:

| Set                                                 | Classification |
| --------------------------------------------------- | -------------- |
| `git`, authenticated `gh`, `deno`, the `claude` CLI | host-fatal     |
| container runtime + worker image                    | host-fatal     |
| a configured `container_extension` (Issue #982)     | host-fatal     |
| `jq`, `timeout`                                     | informational  |

A host-fatal gap exits 1; an informational one is reported and never fails
setup. So a correctly provisioned host runs `./setup.sh` as-is — the
`VIBE_SKIP_PREREQ_CHECK=true` workaround is no longer needed, and skipping the
probe now also hides the checks setup genuinely depends on. The `claude` CLI
stays host-fatal because setup mints and validates the worker's OAuth token with
it.

Installing a tool never reclassifies it: the classification follows the mode,
not what happens to be present.

```mermaid
flowchart TD
    S["./setup.sh"] --> CP["Host-fatal:<br/>git · gh (auth) · deno · claude<br/>container runtime + worker image"]
    CP -.->|informational| CI["jq · timeout<br/>(the image provides them)"]
    CP -->|missing| X["exit 1 — named gap + fix"]
    CP -->|ok| G["configure, sync labels, branch protection"]
    CI -.-> G
    style X fill:#9d0208,stroke:#6a040f,color:#fff
    style G fill:#2d6a4f,stroke:#1b4332,color:#fff
```

### Interactive install offer

When `./setup.sh` runs in a terminal, each failed check that has an install plan
is offered to you one at a time, defaulting to no:

```text
?  jq is not installed. Install it now with Homebrew? [y/N]
```

The offer covers the tools the host needs, the container runtime included . The
prompt names the package manager the plan uses; the container-runtime prompts go
further and name the exact argv, `sudo` included, before anything runs. Consent
runs the plan's commands with their output streamed (so a slow `brew install` or
a `sudo` password prompt is visible), then **re-runs the probe for that tool** —
a tool that installs successfully shows as `✓` in the same run. The final exit
status always comes from that re-probe, never from "we tried": a declined
install, a failed install, or a tool with no plan leaves its check failed.

```mermaid
flowchart TD
    F["failed check"] --> AI{"--auto-install?"}
    AI -->|yes| PL{"install plan?"}
    AI -->|no| T{"stdin a terminal<br/>and not VIBE_NO_AUTO_INSTALL?"}
    T -->|no| W["report + fail, naming the<br/>withheld offer (Issue #33)"]
    T -->|yes| PL
    PL -->|none| R["report + fail — unchanged"]
    PL -->|yes| Q{"consent? [y/N]<br/>(auto-yes with --auto-install)"}
    Q -->|no| R
    Q -->|yes| I["run steps, streamed"]
    I --> RP["re-probe the tool"]
    RP -->|passes| OKC["✓ in this run"]
    RP -->|still fails| R
    style R fill:#9d0208,stroke:#6a040f,color:#fff
    style W fill:#9d0208,stroke:#6a040f,color:#fff
    style OKC fill:#2d6a4f,stroke:#1b4332,color:#fff
```

**What setup never installs.** The offer is deliberately narrow, and these gaps
are always yours to close by hand:

| Never installed                                                    | Why                                                                                                                               | What you run                                                                                                                                                                                                                            |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication                                                     | A credential is never provisioned behind a `[y/N]` prompt. The `gh` **binary** can be installed for you; authenticating it cannot | `gh auth login` (a `github_app_required` host uses its [App key](GITHUB-APP-IDENTITY.md#minimal-configuration) for the worker instead), and the coding-agent credential provisioning [below](#-credential-provisioning-non-interactive) |
| `git`                                                              | A bootstrap dependency — on macOS it arrives with the Xcode command line tools, a large separate interactive download             | `xcode-select --install`, or your distribution's `git` package                                                                                                                                                                          |
| Anything on a host with no Homebrew (macOS) or apt (Debian/Ubuntu) | No plan resolves, so nothing is offered rather than a remote installer script being run                                           | The manual hint setup prints beside the failed check                                                                                                                                                                                    |
| `deno` on Debian/Ubuntu                                            | No distribution package exists and the upstream path is `curl … \| sh` — a remote script setup will not run for you               | [deno.com](https://deno.com/)                                                                                                                                                                                                           |
| rustup on macOS                                                    | Homebrew's `rustup` is keg-only, so it would not be on `PATH`; the upstream path is a remote script                               | [rustup.rs](https://rustup.rs)                                                                                                                                                                                                          |
| rustup on Debian/Ubuntu with the distribution's `rustc` installed  | The `rustup` package conflicts with `rustc` and `cargo`; the plan passes `--no-remove`, so apt stops rather than removing them    | Remove the distribution Rust, or install rustup from [rustup.rs](https://rustup.rs)                                                                                                                                                     |
| A C linker on macOS or Windows                                     | macOS's linker comes with the Xcode command line tools; Windows needs the Visual Studio Build Tools with a workload choice        | `xcode-select --install`, or the Build Tools' "Desktop development with C++" workload                                                                                                                                                   |

**When an install is declined or fails.** The check stays failed and setup exits
non-zero — it is never reported as "we tried". Setup prints the manual hint for
that tool, so install it yourself and re-run `./setup.sh`; the probe is
idempotent and the offer only reappears for whatever is still missing. A failed
step also prints the command and its exit code, so you can run the same command
by hand and see the package manager's own error.

#### The container runtime on macOS

macOS has one candidate, Apple `container`, and two failure modes with different
offers — a stopped service is never reinstalled:

- Binary absent → `brew install container` **then** `container system start`.
- Binary present, service stopped → `container system start` alone.

Homebrew or nothing: with no Homebrew there is no offer at all — setup never
downloads a `.pkg` or an installer script — just the manual hint and a failed
check. The runtime is re-probed in the same run, so a `brew install` that exits
zero while the service still cannot answer stays a failed check.

#### The container runtime on Linux

The runtime check has two candidates on Linux, so it is offered in the probe's
own preference order — Docker first, then Podman only if Docker is declined or
has no plan. One runtime is ever acted on, never both:

```text
?  Docker is not installed. Run `sudo apt-get install -y docker.io` now? This
   runs with sudo and may ask for your password. [y/N]
```

Three rules keep it honest:

- **Absent is not stopped.** When the probe ran the binary and it exited
  non-zero, the runtime is installed and its daemon did not answer, so the offer
  is `sudo systemctl start docker` (or `podman machine start`) rather than an
  install.
- **Sudo is shown before it runs.** The prompt names the exact command and says
  it may ask for a password. Nothing you were not shown is executed.
- **Group membership is reported, never fixed.** A fresh `docker.io` leaves you
  outside the `docker` group, so the re-probe still fails with a permission
  error. Setup says so and prints the `sudo usermod -aG docker "$USER"` plus
  re-login instruction — the check stays failed until you have done it.

Docker comes from the distribution's own `docker.io` package: adding Docker's
apt repository and signing key is a supply-chain change that does not belong
behind a consent prompt. On a non-apt distribution (dnf, pacman, …) nothing is
offered and today's manual hints stand. macOS runs its own offer (above).

#### The Windows table

Windows plans come from **winget**, one package per tool:

| Tool              | winget id                                    |
| ----------------- | -------------------------------------------- |
| git               | `Git.Git`                                    |
| gh                | `GitHub.cli`                                 |
| deno              | `DenoLand.Deno`                              |
| jq                | `jqlang.jq`                                  |
| container runtime | `Docker.DockerDesktop`, then `RedHat.Podman` |

Every step pins `--source winget --exact`, so a private source an operator added
for something else can never answer for a well-known id, and `--silent` keeps a
vendor installer from opening a wizard nothing is there to click through. There
is no sudo on Windows — winget elevates through UAC itself, and the step
description says so.

Two Windows-specific rules:

- **`git` is installable here.** It is never auto-installed on macOS (it comes
  with the Xcode command line tools) or Linux (a hard bootstrap dependency);
  winget's package is neither, so Windows has a plan.
- **A stopped runtime is never reinstalled.** Docker Desktop is a GUI
  application and the Podman machine is per-user state, so a runtime that is
  installed but not answering gets no offer at all — the probe's own hint
  ("start Docker Desktop") stands, rather than a multi-gigabyte reinstall that
  would not start it.

`timeout` has no Windows plan: winget packages no GNU coreutils, and Windows is
container-only, so `timeout` is container-owned there and never host-fatal.

Unattended runs never install without prior consent: with no TTY the offer
cannot prompt, so setup reports and fails — but never silently (Issue #33): the
report names the failed checks an offer _was_ available for and why it was
withheld. `./setup.sh --auto-install` (or `.\setup.ps1 -AutoInstall`) is the one
sanctioned pre-consent — an explicit per-invocation flag, never an environment
variable — approving every offer so a scripted run installs what it can, each
approval reported as it happens. `VIBE_NO_AUTO_INSTALL=true` suppresses the
offer while keeping the probe; `VIBE_SKIP_PREREQ_CHECK=true` still skips the
probe, and therefore the offer, entirely.

One host tool the table does not cover: answering `setup.sh`'s interactive
prompts merges the answers into `.config.json` with `jq`, so an interactive run
on a host without `jq` exits with that named reason rather than dropping the
answers. Set the `VIBE_*` variables and run setup non-interactively instead.
`setup.ps1` has no such gap — PowerShell parses and writes JSON itself, so a
Windows host needs no `jq` at all.

The setup creates a `.config.json` file (gitignored) containing your private
configuration.

To add additional repositories to an existing config:

```bash
VIBE_ADD_REPOS="myorg/new-repo" \
./setup.sh
```

## 🔐 Credential Provisioning (Non-Interactive)

Unattended operation is a hard requirement: **no runtime step may reach an
interactive credential mechanism** — no GUI prompt, no browser login, no
`gh auth login`, no interactive coding-agent provider login, and **no macOS
Keychain lookup**. The worker reads token and config _files_, and never a host
credential store.

`setup.sh` provisions one dedicated directory from environment variables, with
no prompt when they are set. The worker consumes it at runtime (the container
mounts it read-only):

```text
~/.vibe-coder/credentials/        0700  (override with VIBE_CREDENTIAL_DIR)
├── gh/hosts.yml                  0600  the worker's GH_CONFIG_DIR host material
├── claude/provider.env           0600  the Claude Code credential
├── codex/provider.env            0600  the Codex CLI credential (when enabled)
└── gemini/provider.env           0600  the Gemini CLI credential or `GEMINI_CLI_HOME` login selector (when enabled)
```

A `github_app_required` host needs no `gh/hosts.yml`. Its GitHub credential is
the [App private key](GITHUB-APP-IDENTITY.md#the-workers-own-identity).

Nothing else belongs in that directory — it holds exactly the worker's GitHub
credential and one credential per enabled agent vendor, and nothing more. Each
vendor's credential lives in its own sub-directory, and only the providers
enabled for a run are mounted into the container, so no vendor can read
another's secret.

```bash
VIBE_LAUNCHAGENT_GH_TOKEN="ghp_your_token" \
VIBE_LAUNCHAGENT_ANTHROPIC_API_KEY="sk-ant-your_key" \
./setup.sh
```

Set only the variables for the vendors you use: an unset provisioning variable
leaves that provider unprovisioned and never disturbs an existing credential
file.

`setup.sh` writes exactly one credential file per vendor, and there is no
provisioning variable for a second one. A host holding several Claude
subscriptions may add `claude/provider-2.env`, `provider-3.env` … by hand — each
run then starts on whichever has the most budget left — but that is an
operator's own edit, with no launcher, crontab or `VIBE_LAUNCHAGENT_*` change
behind it ([Several Claude tokens](SETUP.md#several-claude-tokens)).

| Variable                                                                               | Description                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VIBE_CREDENTIAL_DIR`                                                                  | Credential directory (default: `~/.vibe-coder/credentials`)                                                                                                                                                          |
| `VIBE_LAUNCHAGENT_GH_TOKEN` / `GH_TOKEN`                                               | GitHub token written to `gh/hosts.yml`                                                                                                                                                                               |
| `VIBE_LAUNCHAGENT_ANTHROPIC_API_KEY` / `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` | Claude credential written to `claude/provider.env`                                                                                                                                                                   |
| `VIBE_LAUNCHAGENT_OPENAI_API_KEY` / `OPENAI_API_KEY` / `CODEX_API_KEY`                 | Codex credential written to `codex/provider.env`                                                                                                                                                                     |
| `VIBE_LAUNCHAGENT_GEMINI_API_KEY` / `GEMINI_API_KEY` / `GOOGLE_API_KEY`                | Gemini credential written to `gemini/provider.env` (a Google-account login is selected by `GEMINI_CLI_HOME=<path>` in that file instead; see [Provider parity](PROVIDER-PARITY.md#subscription-only-billing-policy)) |
| `VIBE_LAUNCHAGENT_DEEPSEEK_API_KEY` / `DEEPSEEK_API_KEY`                               | DeepSeek credential written to `deepseek/provider.env`. DeepSeek has no interactive login, so this variable is the only way to provision it; the agent binary is Anthropic's, but the key is DeepSeek's              |

When these variables are set, `setup.sh` writes the files with owner-only
permissions, points `gh_config_dir` at `<credential dir>/gh`, and never offers
the interactive `gh auth login` prompt for that directory. The prompt remains
available only for an operator-chosen gh config directory at a terminal — never
on the runtime path.

**Startup fails loudly and early** when the material is absent or unusable.
Before it resolves the GitHub user or starts any work, the worker runs the
credential preflight (`worker/deno/lib/credential_preflight.ts`) and aborts with
exit 1 and a named, actionable message — `credential-dir-missing`,
`credential-dir-empty`, `credential-dir-unreadable`,
`github-credentials-missing`, `github-app-key-missing`,
`provider-credentials-missing`, `credential-permissions-too-open`,
`provider-token-file-unrecognised`, or `unexpected-credential-material` — rather
than degrading into a mid-run auth error. A `provider-credentials-missing`
failure names the enabled provider that lacks a credential and the variable that
provisions it, so a multi-vendor run says which vendor to fix.
`github-app-key-missing` applies with `github_app_required`: point
`github_app_private_key_path` at the App's PEM file, mode `600` (see
[GitHub App identity](GITHUB-APP-IDENTITY.md#the-workers-own-identity)).
Provider and GitHub failures are classified with the same predicates the runtime
auth surfaces use (`isClaudeAuthError`, `isGhAuthError`), so the preflight and a
mid-run failure agree on what an auth error is.

```mermaid
flowchart LR
    E["VIBE_LAUNCHAGENT_GH_TOKEN<br/>VIBE_LAUNCHAGENT_ANTHROPIC_API_KEY"] --> S["setup.sh<br/>provision_vibe_credentials"]
    S --> D["~/.vibe-coder/credentials<br/>0700 / files 0600"]
    D --> P["worker startup<br/>credential preflight"]
    P -->|present and usable| W["✅ run the worker"]
    P -->|missing / unreadable / too open| F["❌ exit 1<br/>named, actionable message"]
    style W fill:#2d6a4f,stroke:#1b4332,color:#fff
    style F fill:#c9184a,stroke:#800f2f,color:#fff
```

The credential _directory_ is the only path that works on a contained host: the
container is started with no token variables passed through, so credentials
exported into the launcher's environment (the LaunchAgent path below) never
reach the worker. `VIBE_LAUNCHAGENT_GH_TOKEN` and
`VIBE_LAUNCHAGENT_ANTHROPIC_API_KEY` remain the way to _provision_ that
directory through `setup.sh`.

`worker/deno/tests/interactive_login_scanner_test.ts` keeps the invariant fixed:
it scans the runtime modules and launchers for `gh auth login`, a provider
login, or a Keychain lookup, and fails the quality gate if one reappears.

## 🍎 LaunchAgent Setup (macOS)

On macOS, `setup.sh` interactively offers to configure a LaunchAgent that runs
the worker automatically every 5 minutes. LaunchAgents load into your logged-in
user session (the `gui/<uid>` domain), which is the domain Apple `container` is
reachable from; the worker itself needs no graphical session, because the
browser it uses is headless and inside the container
([Containment](CONTAINMENT.md)).

When you run `setup.sh` on macOS from a terminal, it asks:

```
Install the LaunchAgent now? [y/N]
```

Answer **y** on machines that should run unattended via launchd. Answer **n** —
or press Enter, which is the default — on a machine where you keep starting the
worker manually with `loop.sh` (for example a laptop in daily interactive use).
Non-interactive runs (no TTY) and non-macOS hosts skip the offer automatically —
there is no longer a `VIBE_SETUP_LAUNCHAGENT` env var to set.

Declining on a host that already has the agent asks what to do with it, and
every one of those prompts defaults to **no**: a bare Enter leaves the host
exactly as it was (Issue #1369).

```
Remove the installed LaunchAgent now? [y/N]      ← only an explicit y uninstalls
Load the LaunchAgent again now? [y/N]            ← offered when the plist is on disk but launchd has no such service
```

The second prompt is the repair for a host whose agent was booted out: the plist
survives, so the old `--status` called it `installed` while nothing ran the
worker. `./setup.sh` now asks launchd (`launchctl print gui/<uid>/<label>`) and
reloads the plist rather than reporting it up to date.

### LaunchAgent guard

Installing the LaunchAgent also adds one line to your crontab, marked
`# vibe-launchagent-guard`. macOS may ask you to allow that. Every 5 minutes it
runs `infra/host/launchagent-guard.sh`, which works even when launchd is not
running the worker:

| It finds                                                                           | It does                                                                           |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| The plist is missing                                                               | Restores it from the saved copy, then loads it                                    |
| launchd does not hold the agent (seen after a macOS upgrade)                       | Loads it again                                                                    |
| A running launcher whose logs have been silent for 2 hours, on two checks in a row | Restarts it                                                                       |
| Nobody is logged in                                                                | Nothing: the agent needs a logged-in session, so a rebooted Mac waits for a login |
| The agent was disabled with `launchctl disable`                                    | Nothing: that is how to pause the worker                                          |

Each repair is a line in `launchagent-guard.log`, beside the worker's logs. The
saved copy is in `~/.vibe-coder/launchagent-guard`, readable only by you.
`launchagent --uninstall` removes the guard too. A `launchctl bootout` by hand
does not: the guard loads the agent again within 5 minutes. A host set up before
the guard existed gets it by running `./setup.sh` again and answering **y**.

**Setup with LaunchAgent:**

```bash
VIBE_ALLOWED_AUTHOR=myusername \
VIBE_REPOS="myorg/repo1" \
VIBE_LAUNCHAGENT_GH_TOKEN="ghp_your_token" \
VIBE_LAUNCHAGENT_ANTHROPIC_API_KEY="sk-ant-your_key" \
./setup.sh
# → answer y at the "Install the LaunchAgent now?" prompt
```

**LaunchAgent environment variables:**

These only tune the _generated_ LaunchAgent (tokens, paths, logs); whether it is
installed is decided by the interactive prompt above, not by an env var.

| Variable                             | Description                                                                                                          |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `VIBE_LAUNCHAGENT_GH_TOKEN`          | GitHub token (avoids Keychain dependency)                                                                            |
| `VIBE_LAUNCHAGENT_ANTHROPIC_API_KEY` | Anthropic API key for Claude CLI                                                                                     |
| `VIBE_LAUNCHAGENT_FALLBACK_PATHS`    | Extra PATH locations (default: `/opt/homebrew/bin:/usr/local/bin`)                                                   |
| `VIBE_LAUNCHAGENT_DIR`               | Custom LaunchAgents directory (default: `~/Library/LaunchAgents`)                                                    |
| `VIBE_LOGS_DIR`                      | Logs directory (default: the platform's own location — see [Where the logs go](CONFIGURATION.md#-where-the-logs-go)) |
| `VIBE_SKIP_LAUNCHCTL`                | Set to `true` to skip launchctl commands (for testing)                                                               |

**Screenshot support environment variables:**

| Variable                        | Description                                                                                                                                                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `VIBE_SETUP_SCREENSHOT_SUPPORT` | Set to `true` to enable screenshot support via Playwright MCP (Model Context Protocol)                                                                                                                                                                       |
| `VIBE_SKIP_SCREENSHOT_INSTALL`  | Set to `true` to skip browser installation (for testing)                                                                                                                                                                                                     |
| `VIBE_MCP_CONFIG_DIR`           | Directory for `.mcp.json` (default: script directory)                                                                                                                                                                                                        |
| `VIBE_SCREENSHOT_DIR`           | Directory name for screenshots (default: `docs/evidence`)                                                                                                                                                                                                    |
| `VIBE_BROWSER_PROFILE_DIR`      | Disposable directory the browser writes its profile to (default: `/tmp/vibe-playwright-profile-<user>`, per-account since Issue #1242). Must be an **absolute** path outside the checkout — a relative or inside-the-checkout value is refused (Issue #1293) |
| `VIBE_IMGBB_API_KEY`            | ImgBB API key for automatic screenshot uploads, when `.config.json` states no `imgbb_api_key` (Issue #1032)                                                                                                                                                  |

**Testing/CI environment variables:**

| Variable                 | Description                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VIBE_SKIP_PREREQ_CHECK` | Set to `true` to skip the prerequisite **probe** entirely — nothing is checked, so nothing is offered either (CI only; a container-only host does not need it)                                                                                                                                                                                                                         |
| `VIBE_NO_AUTO_INSTALL`   | Set to `true` to skip only the install **offer** — the probe still runs, still reports every gap, and names the offer it withheld (Issue #33). For an operator who manages packages themselves. The inverse — consenting to every offer in advance — is deliberately not an environment variable: it is the `--auto-install` flag (`-AutoInstall` for setup.ps1), typed per invocation |
| `VIBE_SKIP_AUTH_CHECK`   | Set to `true` to skip authentication checks                                                                                                                                                                                                                                                                                                                                            |

The setup is idempotent — running it multiple times produces identical results.

**Logs** are written to the host log directory
([Where the logs go](CONFIGURATION.md#-where-the-logs-go)):

- `launchagent-stdout.log` — Standard output
- `launchagent-stderr.log` — Standard error
- `worker.log` — Worker activity log

## 🔄 Running as a Background Service

### 😴 Each launch keeps the host awake

Every launch holds an idle-sleep assertion for its own lifetime (Issue #5738).
Without it, macOS idle sleep suspended the container mid-run and each run hit
its deadline before the issue scan:

- **macOS** — `run.sh` starts `caffeinate -i -w <launcher PID>` in the
  background and logs `holding an idle-sleep assertion for this launch`.
  `caffeinate` exits by itself when the launcher does, so the host sleeps
  normally between runs. Only idle sleep is held off: closing the lid or
  pressing the power button still sleeps the machine.
- **Windows** — `run.ps1` calls
  `SetThreadExecutionState(ES_CONTINUOUS |
  ES_SYSTEM_REQUIRED)`. Windows
  releases it when the launcher's process exits.
- **Linux** — no change.

It is best-effort. A missing `caffeinate` or a failed call logs one warning line
and the launch carries on with the same exit status.

### ⏰ Recommended: Using cron (5-minute intervals)

The script is designed to be run from cron every 5 minutes. It will:

- Exit immediately if another instance is already running
- Run for ~1 hour (`run_target_seconds`) before exiting (allowing fresh code to
  be pulled)
- Self-heal by resetting the repo to its origin default branch (`origin/HEAD`)
  on each start

```bash
# Edit crontab
crontab -e

# Add this line to run every 5 minutes:
# Linux; on macOS the log directory is ~/Library/Logs/vibe-coder
*/5 * * * * /path/to/VibeCoder/run.sh >> ~/.local/state/vibe-coder/cron.log 2>&1
```

> **📝 Note on cron PATH (macOS/Homebrew):**

- cron runs with a minimal `PATH`, and the launcher needs `deno` and the
  container runtime on it, plus the pinned `rustc`, Cargo and a C linker
  whenever the [host executable](#host-rust-executable) has to be built. Its
  version check needs Python 3.11 or newer on it at every launch. rustup's
  default `~/.cargo/bin` (or `$CARGO_HOME/bin`) is searched automatically.
- `run.sh` appends
  `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` to the
  caller's `PATH` and also probes `~/.deno/bin/deno`, where the official Deno
  installer puts it. When either tool lives somewhere else, set `PATH` in the
  crontab entry itself.
- Inside the container the driver re-resolves `PATH` in-process from the image's
  own PATH, and passes the resolved Deno directory on to the repo scripts it
  spawns — notably a repo's `bump-deps.sh`, whose `command -v deno` pre-flight
  would otherwise fail and silently revert every dependency bump on that host.
  Host `PATH` gaps therefore cannot reach the worker's toolchain.
- **Credentials do not travel through the environment.** The container is
  started with no token variables passed through, so `GH_TOKEN=... run.sh` in a
  crontab has no effect — provision the credential directory instead
  ([Credential Provisioning](#-credential-provisioning-non-interactive)).

### 🐧 Using systemd (Linux)

Create `/etc/systemd/system/auto-issue-worker.service`:

```ini
[Unit]
Description=Auto Issue Worker
After=network.target

[Service]
Type=simple
User=youruser
WorkingDirectory=/path/to/VibeCoder
ExecStart=/path/to/VibeCoder/run.sh
Restart=always
RestartSec=300

[Install]
WantedBy=multi-user.target
```

> **📝 Note:** Worker configuration is managed via `.config.json`, not
> environment variables. Run `./setup.sh` before enabling the service. See the
> [Configuration Reference](CONFIGURATION.md) for details.

Then:

```bash
sudo systemctl enable auto-issue-worker
sudo systemctl start auto-issue-worker
```

### 🍎 Using launchd (macOS)

**Recommended:** Use `./setup.sh` to automatically configure the LaunchAgent.
See [LaunchAgent Setup](#-launchagent-setup-macos) above.

**Manual setup:** Create
`~/Library/LaunchAgents/com.vibe.auto-issue-worker.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.vibe.auto-issue-worker</string>
    <key>ProgramArguments</key>
    <array>
        <string>/path/to/VibeCoder/run.sh</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/path/to/VibeCoder</string>
    <key>StartInterval</key>
    <integer>300</integer>
</dict>
</plist>
```

Then restrict it to your own account:

```bash
chmod 600 ~/Library/LaunchAgents/com.vibe.auto-issue-worker.plist
```

> **🔒 Security:** `./setup.sh` writes this file 0600 because a plist carrying
> `VIBE_LAUNCHAGENT_GH_TOKEN` or `VIBE_LAUNCHAGENT_ANTHROPIC_API_KEY` in its
> `EnvironmentVariables` block holds those credentials in plaintext. A
> hand-written plist gets your umask instead, so set the mode yourself. Every
> path you paste into the file is XML — a directory name containing `&`, `<` or
> `>` must be written as `&amp;`, `&lt;` or `&gt;` or launchd will reject the
> document (Issue #1220).

> **📝 Note:** Worker configuration (e.g., `allowed_authors`, `repos`) is
> managed via `.config.json`, not environment variables. Run `./setup.sh` before
> starting the LaunchAgent to create the config file. See the
> [Configuration Reference](CONFIGURATION.md) for details.

#### 🔧 LaunchAgent Commands

```bash
# Load into your GUI session (macOS 13+)
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.vibe.auto-issue-worker.plist

# Enable it
launchctl enable "gui/$(id -u)/com.vibe.auto-issue-worker"

# Start immediately
launchctl kickstart -k "gui/$(id -u)/com.vibe.auto-issue-worker"

# Check status
launchctl print "gui/$(id -u)/com.vibe.auto-issue-worker"

# View recent logs
log show --last 1h --predicate 'process == "launchd" AND eventMessage CONTAINS "com.vibe.auto-issue-worker"'

# Stop
launchctl kill TERM "gui/$(id -u)/com.vibe.auto-issue-worker"

# Pause: the guard loads an agent that is only unloaded again within 5 minutes,
# so disable it first. To resume, enable it and load it as above
launchctl disable "gui/$(id -u)/com.vibe.auto-issue-worker"
launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/com.vibe.auto-issue-worker.plist
```

### 🪟 Using Task Scheduler (Windows)

The worker provides PowerShell equivalents (`setup.ps1`, `run.ps1`, `loop.ps1`)
for Windows deployment, so a Windows host is onboarded and supervised without
WSL or Git Bash. Task Scheduler runs the worker every 5 minutes.

**Prerequisites:**

- [Docker](https://docs.docker.com/desktop/install/windows-install/) or
  [Podman](https://podman.io/) — Windows is container-only by design, so the
  runtime is not optional there; the launcher auto-detects whichever is
  available
- [Deno](https://deno.com/) installed and on PATH for the remaining host
  commands
- Python 3.11+ for the host executable installer
- [PowerShell](https://learn.microsoft.com/powershell/) — Windows PowerShell 5.1
  (built in) or PowerShell 7 (`pwsh`)
- [Git for Windows](https://gitforwindows.org/) — to clone the repository; the
  runtime path needs neither git nor bash on the host
- The pinned Rust compiler and Cargo plus a C linker for the
  [host executable build](#host-rust-executable)

Deno, Python, rustup and the container runtime are offered by `.\setup.ps1`
itself: run it in a terminal and each missing tool gets one `[y/N]` prompt
naming the exact winget command before anything runs (see
[Interactive install offer](#interactive-install-offer)).

The coding-agent CLI, `gh`, `jq` and coreutils `timeout` ship inside the
container image (see [Container Image](CONTAINER.md)), so none is a host
prerequisite.

**Onboarding:**

```powershell
git clone https://github.com/<your-org>/VibeCoder.git
cd VibeCoder
.\setup.ps1
```

`setup.ps1` is the twin of `setup.sh`: it delegates every platform-neutral step
to the same Deno setup CLI — prerequisites, config, label sync, workflow audit,
`.gitignore` sync, collaborator precheck, branch protection, hooks — and adds
only the interactive layer Windows needs. A parity test compares the two
scripts' contracts, so a step added to one and not the other fails the quality
gate.

It walks you through the credential flow as well: it copies your `gh` identity
into the credential directory with the token materialised (Windows Credential
Manager is unreachable from the container), runs `claude setup-token` and
captures the token from a redirected transcript — PowerShell has no `script(1)`
to hand the CLI a pty, so when nothing can be read back it falls back to a
hidden paste prompt — and then proves the stored token with a live
`claude -p "Say hello"` call before trusting it.

**Registering the scheduled task:**

At the end of an interactive run, `setup.ps1` offers to register the task for
you — the Windows analogue of the macOS LaunchAgent offer. Accept it and nothing
below needs doing by hand:

```text
[i]  The Windows scheduled task runs the worker automatically via Task
[i]  Scheduler (run.ps1 every 5 minutes, and again at logon).
  Register the scheduled task now? [y/N]
```

Both this prompt and the unregister offer that follows a decline default to
**no** — a bare Enter leaves the host as it is, matching `setup.sh` (Issue
#1369).

The registered definition runs `run.ps1` from the checkout every five minutes
under a logon trigger, with `IgnoreNew` so a second launch never stacks on a
still-running worker. It runs in your interactive session — the closest analogue
of the LaunchAgent's `gui/<uid>` domain — so the worker keeps desktop access
while you are logged in. Unlike the macOS plist, the task definition embeds **no
secrets**: the worker reads its credentials from the credential directory, so
the XML leaks nothing.

**Registering it by hand instead:**

1. Open Task Scheduler (`taskschd.msc`)
2. Click **Create Task** (not "Create Basic Task")
3. **General tab:**
   - Name: `VibeCoderAutoIssueWorker`
   - Run only when the user is logged on
4. **Triggers tab:**
   - New trigger: at log on, repeat every 5 minutes, for a duration of
     "Indefinitely"
5. **Actions tab:**
   - Program/script: `pwsh.exe` (or `powershell.exe`)
   - Arguments:
     `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\path\to\VibeCoder\run.ps1"`
   - Start in: `C:\path\to\VibeCoder`
6. **Settings tab:**
   - Allow task to be run on demand
   - Do not start a new instance if one is already running

**Alternative: Using `loop.ps1`**

For environments without Task Scheduler (e.g., containers), use the convenience
wrapper:

```powershell
# Runs continuously, re-invoking run.ps1 with 60-second sleeps
.\loop.ps1
```

> **🔄 Both supervisors refresh the checkout every cycle.** `loop.sh` and
> `loop.ps1` end each cycle with a `git pull` (Issue #1401), so a supervised
> host picks up every merged fix — including the fix for whatever is breaking
> it. `run.sh` / `run.ps1` update the checkout too (`worker-checkout-update`),
> but only once a cycle reaches that step; a run that dies earlier never gets
> there, and without the supervisor's own pull the host would run the revision
> it was started with for ever. A failed pull is logged and the loop continues.

> **📓 Both supervisors log each cycle where `log-dir` says.** `loop.sh` and
> `loop.ps1` ask the host program's `log-dir` for the log directory (Issue
> #6365) — the `.config.json` `log_dir` key, then the platform default — and
> write a per-cycle `launch-<epoch>.log` there, newest 50 kept (Issues #633,
> #873, #1402). `loop.ps1` resolved nothing at all until Issue #1402, so a
> supervised Windows host left no record an operator could find. It invokes
> `run.ps1` in-process, and `run.ps1` writes its own diagnostics straight to the
> console, so the file holds the **supervisor's** account of the cycle — the
> launcher's exit status, the backoff, the checkout refresh — rather than
> `run.ps1`'s output, which `loop.sh` captures only because it spawns `run.sh`
> as a child. When the resolver cannot be reached the supervisor says so on
> stderr and falls back to the pre-1.4.0 `~/logs`.

> **⚠️ `loop.ps1` has no wall-clock cap.** `loop.sh` wraps each run in
> `timeout <VIBE_RUN_MAX_SECONDS>` (default 10800 s) and exports that cap to the
> worker; `loop.ps1` invokes `run.ps1` in-process and does neither, so a wedged
> `run.ps1` blocks the loop until an operator intervenes (Issue #423). The
> container watchdog (`VIBE_CONTAINER_WATCHDOG_SECONDS`, 11400 s) and the
> worker's own run-duration limit still apply, but neither bounds a host-side
> `run.ps1` that never returns. Prefer Task Scheduler on Windows — it owns the
> wall clock there. `loop.ps1` documents the divergence in the file itself, and
> `worker/deno/tests/loop_parity_test.ts` carries it as the named
> `host-side-run-bound` exception (Issue #1403), granted only while a supervisor
> that caps a run also reaps the container the kill orphans.

> **🧪 The two supervisors are held to one contract.**
> `worker/deno/tests/loop_parity_test.ts` reads `loop.sh` and `loop.ps1`,
> extracts the supervision contract each keeps — the never-exit loop, the
> delegated backoff, the resolved log directory, the per-cycle launch log, the
> checkout refresh, the frozen lockfile, and the launcher exit statuses each
> tells apart — and fails on any divergence no named exception covers (Issue
> #1403). The three intended asymmetries are named with the condition that would
> end each one; everything else is a bug in whichever supervisor drifted.
> Nothing checked this until Issue #1403, which is how Issues #1401 and #1402
> survived for months.

> **📝 Note:** `run.ps1` is a thin launcher that locates Deno, asks the
> `container-launch-plan` Deno command what to run, and launches the worker
> container — the same contract `run.sh` follows, with the same mounts and
> privilege flags. Container is the only run mode on every platform (Issue #4;
> Windows always was,): with neither Docker nor Podman available `run.ps1` exits
> non-zero with an actionable message rather than running the worker on the
> host, and a configuration naming a removed mode (`native`, `seatbelt`) exits
> non-zero with the removal explained. It exits with the container's exit
> status, so Task Scheduler and `loop.ps1` observe real failures.

## 🧰 Changing `container_tools` forces an image rebuild

`container_tools` in `.config.json` lists the extra build-time tools this
deployment's image bakes in. The full spec, a worked example and the checksum
rules are in [Container Image](CONTAINER.md#deployer-supplied-build-time-tools);
what matters on a deployed host is that **the selection is baked into the image,
not read at run time**. Editing it changes nothing until the image is rebuilt.

- **Rebuild after every change** — adding a tool, dropping one, bumping a
  version or correcting a digest. The launcher rebuilds only when the image
  reference is absent locally, and the reference is the hash of the _committed_
  container definition: the selection reaches the build as the
  `VIBE_CONTAINER_TOOLS` argument out of `.config.json`, so until Issue #73
  folds it into the hash a selection-only edit leaves the tag unchanged and the
  launcher reuses the image it already has. Delete the image and run the
  launcher again — [Forcing a rebuild](TROUBLESHOOTING.md#forcing-a-rebuild) has
  the commands. A rebuild takes several minutes; superseded tags are pruned
  automatically on later launches.

- **The rebuild downloads and verifies every selected archive.** A wrong or
  drifted SHA-256 fails the build loudly, naming the tool, and no image is
  produced — the fix is to update `.config.json`, never to relax verification.
  See
  [When a checksum stops matching](CONTAINER.md#when-a-checksum-stops-matching).

- **Ask the image what it actually carries** rather than guessing whether it
  predates the change — the installed ids are the directories under the fixed
  prefix:

  ```bash
  docker run --rm --entrypoint ls "vibe-coder:<hash>" /opt/vibe-tools
  ```

  A default image installs nothing extra, so the prefix does not exist at all
  there and the command reports it missing. Inside a started container the
  entrypoint exports the applied ids as `VIBE_IMAGE_CONTAINER_TOOLS`, alongside
  the PATH and environment entries the selection asked for.

## ♻️ Container restart self-healing

Whichever supervisor you use — launchd, cron, systemd, Task Scheduler, `loop.sh`
or `loop.ps1` — a container that exits non-zero is recovered by re-invoking the
launcher, which reconstructs the environment and starts a fresh container. Two
guards apply:

- **Backoff instead of a restart storm.** Consecutive launcher failures are
  counted in `${WORK_DIR}/.container_restart_state.json`; `loop.sh` / `loop.ps1`
  wait longer after each one (base sleep doubled per failure, capped at 30
  minutes) and reset after a successful run. Under a scheduler the fixed
  interval is the retry, and the launcher records the same counter itself.
- **Escalation through the deployment's own hook.** The launcher records the
  phase it reached in `${VIBE_STATE_DIR:-~/.vibe-coder}/last-launch-phase`, so a
  failure is attributed to runtime detection, image build, work volume
  preparation, container start or the worker run. Past the phase's threshold — 2
  for a failed image build, 3 otherwise — the failure is delivered to this
  host's own `callbacks.host_failure` hook, naming the phase (Issue #2108, see
  [Callbacks](CALLBACKS.md#host-level-failures--callbackshost_failure)). A
  pre-claim failure has no issue to comment on and files none: a host with no
  hook configured records the escalation in its own log and self-heal events and
  nowhere else. The crash-notification channel runs unchanged for a crash
  _during_ an issue — a comment on that issue plus the optional webhook, subject
  to its cooldown — but once a hook is configured it is the hook's exit status
  alone that says whether anybody was told.
- **A quota pause is not a failure.** A run that stops because this host is out
  of Claude quota exits **75** and writes `quota-pause.json` in the host log
  directory. That is a scheduled outcome: the failure streak resets, nothing
  escalates, the container is not treated as suspect, and the supervisor
  re-probes at a fixed cadence (`VIBE_QUOTA_PAUSE_SLEEP_SECONDS`, default 3600
  s) rather than doubling its wait — the quota may be extended before its stated
  reset. A host that genuinely _crashes_ while out of quota writes no marker, so
  it backs off exactly as above.

- **A worker already running is not a failure.** One worker per host is a design
  invariant (Issue #26): the work volumes are per-host singletons, so the
  pre-launch reaper stops a second launch rather than letting it die on a
  storage attachment. Both launchers exit **4** for it, and the recorder treats
  that status as its own outcome — the streak resets, the wait is the base
  cadence, and nothing escalates, however many times the scheduler fires while a
  long cycle is still running. The stop is still loud on stderr and in
  `self-heal-summary` (an `another_worker_running` event); it is simply not a
  fault. It used to exit **1**, which the recorder reads as "a bootstrap, config
  or loop failure the worker reported itself", so a healthy host reported itself
  broken for behaving exactly as designed (Issue #1056).

- **A run somebody stopped is not a failure.** `run.sh` forwards SIGTERM/SIGINT
  to the runtime client and exits with **that client's** status — 255 on macOS
  hosts when the container is stopped under it — so an operator's `kill`, a
  launchd stop or a host shutdown used to look exactly like a crash and counted
  towards the escalation streak (Issues #879, #1072). The signal trap now
  declares itself in `${VIBE_STATE_DIR:-~/.vibe-coder}/last-launch-termination`,
  which the recorder **consumes**: a stop is counted neither as a failure nor as
  a recovery, the streak it interrupted is carried through untouched, and the
  next attempt comes at the base cadence. A leftover marker is refused (older
  than an hour) and a run that was never signalled clears it at launch, so a
  genuine crash can never inherit somebody else's stop. The supervisor's **own**
  deadline kill (124/137) stays a failure — a cycle that had to be killed is a
  fault the host must escalate for.

- **A worker already running is not a failure.** One worker per host is a design
  invariant (Issue #26): the work volumes are per-host singletons, so the
  pre-launch reaper stops a second launch rather than letting it die on a
  storage attachment. Both launchers exit **4** for it, and the recorder treats
  that status as its own outcome — the streak resets, the wait is the base
  cadence, and nothing escalates, however many times the scheduler fires while a
  long cycle is still running. The stop is still loud on stderr and in
  `self-heal-summary` (an `another_worker_running` event); it is simply not a
  fault. It used to exit **1**, which the recorder reads as "a bootstrap, config
  or loop failure the worker reported itself", so a healthy host reported itself
  broken for behaving exactly as designed (Issue #1056).

- **A run somebody stopped is not a failure.** `run.sh` forwards SIGTERM/SIGINT
  to the runtime client and exits with **that client's** status — 255 on macOS
  hosts when the container is stopped under it — so an operator's `kill`, a
  launchd stop or a host shutdown used to look exactly like a crash and counted
  towards the escalation streak (Issues #879, #1072). The signal trap now
  declares itself in `${VIBE_STATE_DIR:-~/.vibe-coder}/last-launch-termination`,
  which the recorder **consumes**: a stop is counted neither as a failure nor as
  a recovery, the streak it interrupted is carried through untouched, and the
  next attempt comes at the base cadence. A leftover marker is refused (older
  than an hour) and a run that was never signalled clears it at launch, so a
  genuine crash can never inherit somebody else's stop. The supervisor's **own**
  deadline kill (124/137) stays a failure — a cycle that had to be killed is a
  fault the host must escalate for.

- **A container whose root filesystem went read-only.** At the top of every
  cycle the worker creates and deletes a file in `/tmp`, `/var/tmp`, `TMPDIR`
  and both state volumes, and reads `/proc/mounts` for `emergency_ro` (Issue
  #3179). When the kernel has remounted one of them read-only after I/O errors,
  which is usually the host's disk filling, the run logs
  `ERROR: [ROOT_FS_READ_ONLY]` naming the path and exits **74** before the
  provider health check. Before this it logged `Claude health check failed`
  every cycle until the launch cap. Both supervisors relaunch at the base
  cadence rather than the grown backoff, because a fresh container (whose
  volume-init fscks every named volume) is the repair. It still counts on the
  failure streak, so a host that keeps faulting escalates to its
  `callbacks.host_failure` hook. A deliberately `--read-only` root is not a
  fault.
- **An image that fails its own toolchain self-check.** Before it claims
  anything, the worker probes every toolchain `container/tools.json` pins
  against the running image (Issue #1956) — see
  [The image proves itself at start-up](CONTAINER.md#the-image-proves-itself-at-start-up-issue-1956).
  A mismatch exits **89** with `[TOOLCHAIN-SELFCHECK-FAILED]` naming the
  toolchains, so no issue is claimed and no attempt is spent; both launchers
  name them in `run_core.log` and remove the image reference, and the next
  launch rebuilds rather than reusing the cached tag. Exactly one rebuild per
  reference: the reference removed is recorded, and a second failure of the same
  one is reported as `[TOOLCHAIN_SELFCHECK_UNRECOVERED]` instead of rebuilding
  for ever.

- **A wedged container VM.** Backoff only helps once the launcher returns, and a
  container whose VM stops answering leaves the host-side `container run` client
  waiting on it for ever — three hours of blocked `run.sh` on host-23. Both
  launchers now wait under the launch plan's `watchdog` deadline (the worker's
  maximum run duration plus a 10-minute margin), reap a container that outlives
  it (`<runtime> kill`, then SIGKILL of the host-side client and runtime
  helper), and exit **87** so the next cycle runs. Every launch also reaps
  `vibe-coder-*` containers left behind by an earlier cycle — including one that
  survived a host reboot. Forced reaps are `container_wedged` self-heal events.

Recoveries, backoffs, escalations, quota pauses, already-running stops and
forced reaps are structured self-heal events:
`deno run worker/deno/mod.ts self-heal-summary` shows them. See
[Resilience & Concurrency](workflows/resilience-and-concurrency.md#-container-restart-backoff-and-escalation).

| Variable                            | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOOP_SLEEP_SECONDS`                | Base sleep, and the first failure's backoff (default: 60)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `VIBE_STATE_DIR`                    | State directory holding the launch-phase and launch-termination markers (default: `~/.vibe-coder`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `VIBE_LAUNCH_TERMINATION_FILE`      | Where a signalled launcher declares its stop (default: `${VIBE_STATE_DIR}/last-launch-termination`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `VIBE_TOOLCHAIN_REBUILD_STATE`      | Where a launcher records the image reference it removed over a failed toolchain self-check, so one bad reference buys exactly one rebuild (default: `${VIBE_STATE_DIR}/toolchain-selfcheck-rebuild`)                                                                                                                                                                                                                                                                                                                                                                                    |
| `VIBE_QUOTA_PAUSE_SLEEP_SECONDS`    | Fixed re-probe interval while this host is out of quota (default: 3600)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CRASH_WEBHOOK_URL`                 | Optional webhook the escalation also posts to                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `VIBE_CONTAINER_WATCHDOG_SECONDS`   | Launcher deadline before a container is reaped as wedged (default: the worker's max run duration + 600, which follows `run_target_seconds` and `run_finish_seconds`; with neither set, 10800 + 600 = **11400 s**, which is `loop.sh`'s `VIBE_RUN_MAX_SECONDS` cap plus the same 10-minute margin, so the launcher never reaps a container the supervisor would still allow to run)                                                                                                                                                                                                      |
| `VIBE_GUEST_SILENCE_CHECK_SECONDS`  | How often `run.sh`'s watchdog checks for a silent, unresponsive guest before the deadline (default: 300, `0` turns the early check off; Issue #5161)                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `VIBE_GUEST_SILENCE_SECONDS`        | Ordinary silence threshold before two failed exec probes permit early reaping (default: 900). Apple boot logs confirming a successful managed-process exit at or after the latest worker log allow a 60-second shutdown grace instead; fresh log and exit evidence are checked again after probing. `0` disables both paths (Issues #5161, #6197); see [recovery bounds](TROUBLESHOOTING.md#a-container-that-stopped-answering-exit-87)                                                                                                                                                 |
| `VIBE_IMAGE_BUILD_TIMEOUT_SECONDS`  | Longest one container image build may take before the launcher stops it, heals the builder and retries once (default: 3600)                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `VIBE_WATCHDOG_SUSPEND_MIN_SECONDS` | When the watchdog deadline passes and the client is still running, `run.sh` reads the guest's uptime (`container exec <name> cat /proc/uptime`, bounded to 10 seconds). If that uptime is at least this many seconds below the elapsed time, the host suspended the VM, and the deadline is extended by the suspended time instead of reaping at once (default: 120, `0` turns it off; `run.sh` only; no credit on Docker or Podman, where `/proc/uptime` is the host kernel's; Issue #5544)                                                                                            |
| `VIBE_HARD_KILL_AT_EPOCH`           | Set by the launch plan, not by the operator: the epoch-seconds at which the launcher watchdog kills the container (plan time + `VIBE_CONTAINER_WATCHDOG_SECONDS`). The worker's run timeline reads it as the hard-kill deadline. Always set on a launch: a plan with no usable epoch is refused. A suspended-guest extension (`VIBE_WATCHDOG_SUSPEND_MIN_SECONDS`) can move the real kill later than this epoch, never earlier                                                                                                                                                          |
| `VIBE_RUN_MAX_SECONDS`              | The supervisor's outer wall-clock kill of one run's process (default 10800 s, `0` disables it). When it is unset, `loop.sh` asks `mod.ts run-cap` for the cap that `run_target_seconds` and `run_finish_seconds` imply, before each run (Issue #6206), and exports it with `VIBE_RUN_STARTED_EPOCH` so the worker stops itself first. A still-progressing agent is stopped at the two-hour finish deadline; session and extension budgets leave the kill grace and WIP reserve before that finish — see [The cycle-deadline model](CONFIGURATION.md#%EF%B8%8F-the-cycle-deadline-model) |
| `VIBE_CONTAINER_REAP_GRACE_SECONDS` | Grace after `<runtime> kill` before the reaper escalates to SIGKILL (default: 30)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## 📝 Logs

Logs are written inside the container to `/home/vibe/logs`, which is the **host
log directory** mounted read/write — so every path below is read on the host,
with no `exec` into the container. That directory defaults to the platform's own
location, so ask for it rather than assuming `~/logs`
([Where the logs go](CONFIGURATION.md#-where-the-logs-go)):

View logs in real-time:

```bash
LOG_DIR="$("${VIBE_STATE_DIR:-$HOME/.vibe-coder}/bin/vibecoder" log-dir)"
tail -f "${LOG_DIR}/worker.log"        # Latest worker activity (symlink)
tail -f "${LOG_DIR}/worker-<PID>.log"  # Specific run's log
tail -f "${LOG_DIR}/run_core.log"      # Run core startup/shutdown
tail -f "${LOG_DIR}/run_guard.log"     # PID guard decisions
tail -f "${LOG_DIR}/pull.log"          # Git pull output
```

Prior runs' worker logs are gzipped at the next worker start, so read them with
`zcat`:

```bash
zcat "${LOG_DIR}/worker-<PID>.log.gz" | less
```

Worker logs — plain or gzipped — are deleted once older than
`WORKER_LOG_MAX_AGE_DAYS` (default 3), with header-only stubs pruned after an
hour and a hard cap of `WORKER_LOG_HARD_CAP_COUNT` (default 200) files. Those
three limits are what bounds a `worker-<timestamp>.log`; size rotation applies
to the worker's other logs — `run_core.log`, `worker.log`, `cron.log` and
`security.log` among them — while a run is in flight.

> **💡 Tip:** The worker automatically strips terminal escape sequences from
> Claude Code output, ensuring logs contain only human-readable text.

## 📸 Screenshot Support Setup

When working on UI changes, the worker can capture screenshots as evidence.

### 📋 Prerequisites

**Nothing to install on the host.** The Playwright MCP server and headless
Chromium — with the system libraries Chromium needs — are baked into the
container image at build time, so nothing is downloaded at run time and the host
needs no browser, desktop session or window server. See
[Container Image](CONTAINER.md#headless-chromium--the-browser-is-in-the-image)
and [Containment](CONTAINMENT.md).

The browser profile is written to `/tmp/vibe-playwright-profile-<user>` on the
container's `tmpfs`, so it dies with the container. The per-account suffix
(Issue #1242) keeps two accounts on one host off the same profile path.

### 🔧 Setup

**Setup with screenshot support:**

```bash
VIBE_ALLOWED_AUTHOR=myusername \
VIBE_REPOS="myorg/repo1" \
VIBE_SETUP_SCREENSHOT_SUPPORT=true \
./setup.sh
```

### 📦 What Gets Configured

1. **MCP Configuration** (`.mcp.json`): points the coding agent at the
   Playwright MCP server and at the browser baked into the image
2. **Screenshot Directory**: screenshots saved to `docs/evidence/`

The browser installer is skipped entirely when the image supplies a browser
(`PLAYWRIGHT_BROWSERS_PATH` is set inside the container), so setup performs no
download. The container-build workflow proves it by running the
navigate-and-screenshot smoke test with `--network none`.

### ☁️ Screenshot Upload Configuration

> **⚠️ Important limitation:** GitHub does not support uploading images to PR
> descriptions via the API. You have two options:

**Option 1: Automatic Upload via ImgBB (Recommended)**

1. Get a free API key from https://api.imgbb.com/
2. State it in `.config.json` as `"imgbb_api_key": "your-api-key-here"`. The
   `VIBE_IMGBB_API_KEY` variable still works when the file states no key, but
   since 1.4.0 the file wins when both are set (Issue #1032) and a run that uses
   the variable says so once — see
   [Release notes](RELEASE-NOTES.md#140--the-config-file-wins-over-the-environment).
3. Screenshots will be automatically uploaded and URLs embedded in the PR

**Option 2: Manual Upload**

Without an ImgBB API key, screenshots are saved to `docs/evidence/` and the PR
includes a note about their location.

| Variable              | Description                                                                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `VIBE_IMGBB_API_KEY`  | ImgBB API key for automatic screenshot uploads, when `.config.json` states no `imgbb_api_key` (Issue #1032) |
| `VIBE_SCREENSHOT_DIR` | Custom screenshot directory (default: `docs/evidence`)                                                      |

### 🧪 Testing Screenshot Support

Enable screenshot support through the setup workflow above, then use its
generated `.mcp.json`. It invokes `playwright_mcp_launcher.ts` to verify the
selected Chromium before starting the pinned MCP server. A direct npm command
bypasses that verifier and is not the supported launch path.

```bash
claude "Take a screenshot of http://localhost:3000"
```

> **Supply-chain hardening.** The MCP server in `.mcp.json` uses an exact
> version pin (no `@latest`) and explicit Deno allow-flags (no `--allow-all`).
> The `--deny-env=...` list blocks the worker's high-value secrets —
> `VIBE_IMGBB_API_KEY`, `GH_TOKEN`, `GITHUB_APP_PRIVATE_KEY_PATH`,
> `GIT_SSH_COMMAND`, and `ANTHROPIC_API_KEY` — from being read by the MCP
> process via `Deno.env.get()`. That flag binds the Deno runtime only, not the
> children it spawns under `--allow-run` (Issue #1288), so the generated config
> **also blanks every one of those names in the server's `env` block** — the map
> the MCP client merges over the inherited environment, and therefore what a
> child such as `printenv` actually sees. `--deny-read` / `--deny-write` cover
> the credential stores (`~/.ssh`, `~/.config/gh`, `$GH_CONFIG_DIR`, the GitHub
> App private key) that the otherwise unscoped `--allow-read` would reach. The
> pin is the canonical knob kept in `worker/deno/setup/playwright_bundle.ts`
> (`PLAYWRIGHT_MCP_VERSION`) and re-exported by `screenshot.ts`; setup's
> explicit npm registry age check gates these specifiers, while Deno applies its
> native minimum age when resolving the committed dependency seed. The generated
> config also passes `--no-config --no-lock`, because the server runs with the
> product checkout as its working directory and would otherwise write its own
> npm entries into that repo's `deno.lock` (Issue #3020).

> **The server process cannot reach cloud metadata (Issue #1386).** The
> generated config grants the MCP server `--allow-net` and then takes the
> metadata endpoints back off it with
> `--deny-net=169.254.169.254,169.254.170.2,[fd00:ec2::254],metadata.google.internal,metadata.goog,100.100.100.100`
> — Deno's deny list beats its allow list. The allow side cannot be scoped:
> `@playwright/mcp` binds a browser server on a unix socket whose name carries a
> fresh guid (`$TMPDIR/pw-<user-hash>/browser/browser@<guid>.sock`), and Deno
> scopes a unix socket by its exact absolute path only — a host allowlist failed
> every `browser_navigate` with
> `NotCapable: … Requires net access to
> "unix:/tmp/pw-…/browser@….sock"`. The
> hosts are the canonical knob `PLAYWRIGHT_MCP_BLOCKED_HOSTS` in
> `worker/deno/setup/screenshot.ts`, shared with `--blocked-origins` below. Like
> every Deno permission this binds the server process only: Chromium is spawned
> under `--allow-run` and does its own networking, so a prompt-injected
> `browser_navigate` is bounded by `--blocked-origins` and the container's
> egress boundary.

> **Cloud metadata is blocked (Issue #1292).** The server defaults to allowing
> every origin, and the navigation target comes from issue and PR text anyone
> can write, so the generated config passes `--blocked-origins` covering the
> instance-metadata endpoints — `169.254.169.254`, the ECS task-metadata
> address, the IPv6 IMDS address, `metadata.google.internal` / `metadata.goog`
> and `100.100.100.100` — each in bare-host and wildcard-port form. Without it a
> prompt-injected agent could screenshot instance credentials into
> `docs/evidence/` and have the worker publish that image on a public PR. The
> hosts are the canonical knob `PLAYWRIGHT_MCP_BLOCKED_HOSTS` in
> `worker/deno/setup/screenshot.ts`. It is a blocklist, not an allowlist,
> because loopback (`127.0.0.1`) and arbitrary documentation hosts are
> legitimate targets; per the package's own caveat it is defence in depth rather
> than a network boundary, and it does not follow redirects.

> **Dependency quarantine is split by ecosystem.** Deno dependencies (JSR /
> `deno.land/x`) are quarantined by Deno's **native** `deno.json`
> `minimumDependencyAge` and the `deno update` /
> `deno outdated --minimum-dependency-age` CLI — **not** Renovate or
> `VIBE_BUMP_QUARANTINE_HOURS`. The canonical config is
> `{ "age": "P1D", "exclude": ["jsr:@stsoftware/*", "npm:@stsoftware/*"] }`:
> external Deno deps wait the **24h** (`P1D`) floor, internal `stSoftwareAU`
> Deno deps update at **0h**. `renovate.json` disables Renovate's `deno` manager
> so the two never overlap. **npm, cargo, and GitHub Actions** keep the existing
> **24h** quarantine via Renovate's `minimumReleaseAge` and
> `VIBE_BUMP_QUARANTINE_HOURS` (default `24`, numbers unchanged).
>
> For `bump-deps.sh`, the longest age a repo configures (its root `deno.json`
> (else `deno.jsonc`) `minimumDependencyAge`, its longest Renovate
> `minimumReleaseAge` (including scoped settings), or its `pnpm-workspace.yaml`
> `minimumReleaseAge`) raises that window above the `VIBE_BUMP_QUARANTINE_HOURS`
> floor and never lowers it (Issue #5751).
>
> `VIBE_BUMP_QUARANTINE_HOURS` must be a **positive whole number of hours**.
> Anything else — `0`, a negative value, `0.5`, or a non-numeric string — logs a
> `[bump-deps] Ignoring VIBE_BUMP_QUARANTINE_HOURS=…` line and falls back to
> `24`. Setting `0` used to switch the external embargo off silently ; there is
> no supported way to disable the quarantine via this variable.

> **CI-installed CLIs are quarantined by pin, not by manifest.** This repo ships
> no npm manifest, so Renovate's npm manager had nothing to manage and the CLIs
> CI installs at build time — `markdownlint-cli2`, plus `pa11y-ci`/`http-server`
> until Issue #1344 removed the Pages workflow — sat outside the quarantine
> entirely; `gem install bundler-audit` sat outside the `Gemfile` tree for the
> same reason. Every such install pins an exact version in the workflow.
> `renovate.json` declares `customManagers` matching the npm pins in
> `.github/workflows/*.yml`, so the **24h** `minimumReleaseAge` applies to them
> like any other ecosystem. `cargo install` steps pin an exact `--version` and
> pass `--locked`, so cargo does not re-resolve the crate's dependency tree past
> the quarantine. No Renovate manager covers those cargo pins yet, so they are
> bumped by hand: the constants in `worker/deno/lib/workflow_definitions.ts` are
> kept equal to this repo's workflows by test. Installs pass `--ignore-scripts`
> where the package permits it, keeping install-time lifecycle scripts off the
> runner.
