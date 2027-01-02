# 🔧 Extending the Worker

The Vibe Coder worker is built on a **Deno TypeScript** architecture with 103 commands, 299 libraries, and 550 test files (counts as of June 2026 — see `worker/deno/` for the current set). Most worker logic lives in `worker/deno/`; Deno-free code uses Rust or small Python scripts as described below. For a quick overview, see the [main README](../README.md).

Extending the worker **from outside** — reacting to a finished issue run without adding code here — is the [post-run callback contract](CALLBACKS.md), which ships a conformance fixture an extension can run against its own hooks. Extending it with **prompts you do not publish** — a label mapped to a template on your own host — is [Custom Label Prompts](CUSTOM-PROMPTS.md). Extending the **container image itself** — services and toolchains of no use to the general public, built as a private layer on the standard image — is [Container Extension](CONTAINER-EXTENSION.md).

## 📋 Table of Contents

- [Architecture](#%EF%B8%8F-architecture)
- [Adding a New Command](#-adding-a-new-command)
- [Adding a Rust Subcommand](#-adding-a-rust-subcommand)
- [Adding a CI Log Provider](#-adding-a-ci-log-provider)
- [Custom Label Prompts](CUSTOM-PROMPTS.md) — the operator-side extension
  point, on its own page
- [Container Extension](CONTAINER-EXTENSION.md) — the image-side extension
  point, with a worked example
- [Running Deno Commands](#%EF%B8%8F-running-deno-commands)
- [Prompt Templates](#-prompt-templates)
- [Shell Integration (Internal)](#-shell-integration-internal)
- [Running Tests](#-running-tests)

## 🏗️ Architecture

The worker uses a command-based architecture implemented in TypeScript:

```mermaid
graph TD
    root["🦕 worker/deno/"]
    mod["mod.ts — Main entry point"]
    types["types.ts — Type definitions"]

    subgraph cmds["📦 commands/"]
        version["version.ts — Version command"]
        clarity["assess_clarity.ts — Issue clarity assessment"]
        suggest["suggest_improvements.ts — Improvement suggestions"]
    end

    subgraph libs["📚 lib/"]
        commands["commands.ts — Command registry"]
        config["config.ts — Configuration loader"]
        defaults["config_defaults.ts — Default values"]
        github["github.ts — GitHub API client"]
        logger["logger.ts — Logging utilities"]
        retry["retry.ts — Retry with backoff"]
        validation["validation.ts — Configuration validation"]
    end

    root --> mod
    root --> types
    root --> cmds
    root --> libs

    style root fill:#2d6a4f,stroke:#1b4332,color:#d8f3dc
    style cmds fill:#3a86ff,stroke:#023e8a,color:#fff
    style libs fill:#8338ec,stroke:#5a189a,color:#fff
```

### 📐 Key Types

- **`Result<T, E>`** — Discriminated union for consistent error handling: `{ ok: true; value: T } | { ok: false; error: E }`
- **`WorkerConfig`** — Worker configuration loaded from `.config.json`
- **`CommandResult<T>`** — Return type for all commands: `{ success: boolean; message: string; data?: T }`
- **`Command`** — Interface for command handlers: `{ name: string; description: string; execute(args, config): Promise<CommandResult> }`

## ➕ Adding a New Command

1. Create a new file in `worker/deno/commands/`:

```typescript
// worker/deno/commands/my_command.ts
import type { Command, CommandResult, WorkerConfig } from "../types.ts";

export const myCommand: Command = {
  name: "my-command",
  description: "Description of what this command does",

  async execute(
    args: Record<string, unknown>,
    config: WorkerConfig
  ): Promise<CommandResult> {
    // Your logic here
    return {
      success: true,
      message: "Result message",
      data: { /* optional data */ },
    };
  },
};
```

2. Register the command in `worker/deno/mod.ts`:

```typescript
import { myCommand } from "./commands/my_command.ts";

export function createDefaultRegistry(): CommandRegistry {
  const registry = createCommandRegistry();
  registry.register(versionCommand);
  registry.register(assessClarityCommand);
  registry.register(myCommand);  // Add your command
  return registry;
}
```

3. Add tests in `worker/deno/tests/my_command_test.ts`

### ⚠️ Registry Error Handling

Registry methods return `Result` types instead of throwing:

```typescript
const registry = createCommandRegistry();
const registerResult = registry.register(myCommand);
if (!registerResult.ok) {
  console.error(registerResult.error.message); // e.g., "already registered"
}

const executeResult = await registry.execute("my-command", {}, config);
if (!executeResult.ok) {
  console.error(executeResult.error.message); // e.g., "Unknown command"
} else {
  console.log(executeResult.value.message); // CommandResult
}
```

## 🦀 Adding a Rust Subcommand

Worker logic is moving from Deno to the `vibecoder` binary, one piece at a time.
A port takes two pull requests:

1. Move the logic to `container/vibecoder/src/<name>.rs`, call it through
   `runVibecoder` (`worker/deno/lib/vibecoder_binary.ts`), and delete the
   TypeScript logic. The existing Deno tests stay as they are and pass against
   the Rust. There is no TypeScript fallback.
2. Move those tests to Rust, and name any test that is dropped, with the reason.

Add each new source file to `CONTAINER_IMAGE_INPUTS`
(`worker/deno/lib/container_image_hash.ts`).

The image builds its own binary. Before their early commands, `run.sh` and
`run.ps1` install a host binary through `infra/host/ensure-vibecoder.sh` and
its PowerShell twin, then recheck it after updating the checkout. Host commands
move in the same two-PR sequence; `log-dir` was the first (Issue #6365), and
sets the pattern the later ports reuse: the launchers start the installed
program directly, the `mod.ts` entry stays as a call to it, and the launcher
harness's `vibecoder` stub (`worker/deno/tests/fixtures/launcher_harness.ts`)
records each command under its name. The program has no dependencies, so
`.config.json` is read with its own small JSON reader
(`container/vibecoder/src/json.rs`): a dependency's build script would run on
every host (#6237). Both installer wrappers call
`infra/host/ensure_vibecoder.py`, a Python 3.11+ standard-library bootstrap that
starts no Deno process. Its metadata
contract and the TypeScript CI gate are checked against the shared fixtures in
`worker/deno/tests/fixtures/host_vibecoder_metadata.ts`. An installation
failure before the checkout update is a warning, and the installed program
answers until the update; after it, a program that is not the checkout's
version stops the launch.

Setup's prerequisite portion of Issue #6240 (Python 3.11+, rustup or the
pinned Rust, and a C linker) is the bootstrap that `setup.sh` and `setup.ps1`
run before every other step (Issue #6444): the script finds Python
(`infra/host/find-python.sh` / `find-python.ps1`, shared with the wrappers),
`infra/host/bootstrap_vibecoder.py` checks Rust and the linker, and the
installer wrapper builds the program. It did not wait for the whole of #6240,
which itself depends on #6238. Keep the remaining setup migration in #6240.

A change to `container/vibecoder/src/`, `Cargo.toml` or `Cargo.lock` must raise
the stable package version above `main`, updating the lockfile with it. The
required Validate Scripts job explicitly fetches `main` and rejects an
unchanged or lower version, malformed metadata or a mismatched lockfile.
Only the branch's own changes count: the gate diffs from the merge base with
`main`, so a Rust change that landed on `main` after the branch point does not
make a branch that touches no Rust fail. A shallow checkout that cannot reach
the merge base compares with `main`'s tip instead, which can only refuse more.
CI continues to build with the Rust pin from `container/tools.json` before
the behavioural tests, including on version changes. Versions are never
committed automatically.

`host-program.yml` runs on each non-draft pull request into `Develop`, `main`
or `milestone/*`, through `quality.yml`'s required `gate` (Issue #6445). On
Linux, macOS and Windows runners it runs setup's bootstrap (`./setup.sh
--bootstrap`, or `.\setup.ps1 -Bootstrap` in Windows PowerShell 5.1), checks
the installed version, and runs `cargo test --locked` with the pinned Rust. It
then runs the bootstrap with Rust and the C linker hidden, and expects exit 1
and both names. So a ported command must build and pass its tests on all three:
put a `#[cfg(…)]` on a test only where the behaviour itself exists on some
systems, and note that Git for Windows checks files out with CRLF, which a test
reading a repository file through `include_str!` sees.

`./quality.sh` and `deno task test:unit` build the binary from the checkout when
`cargo` is installed. A raw `deno test`, and the integration and run-mode tasks,
use the one on PATH, so build it first:

```bash
cargo install --locked --path container/vibecoder
```

The stale-workdir port first has Rust preview the stale candidates. For each one
in turn, Rust classifies the clone again just before its rescue, and only a
clone that is still stale is rescued. The TypeScript adapter then rescues it,
and Rust rechecks freshness and removes that clone alone, before the next rescue
starts. A final sweep over the
remaining entries removes partial clones and reports the rest. Its shared rescue
decisions also live in Rust; requests for ownership,
protected-branch policy and git effects go through the existing TypeScript
owners (`broken_clone.ts`, `git_branch.ts`, `git_timeout.ts`). Each rescue call
replays prior replies to request its next effect without repeating a git
operation. `work_volume_tiers.ts` uses the same rescue adapter. Work-root
reservations remain owned by `work_root_reserved.ts` and are sent to Rust,
so disk-pressure and worktree cleanup keep using the same names.

The `stale-workdir` command fails for an unreadable work root or entry, a failed
removal, or a failed Rust `preview` or `apply` call (a missing binary included;
there is no TypeScript fallback). A clone kept because its rescue failed,
including a failed Rust rescue call, is a warning in the log, not a failure. The
existing Deno tests remain required through `quality.yml`'s `validate-scripts`
workflow. Moving these fixtures to Rust is not yet done: Issue #6236 plans it as
the next PR of this port. The cleanup itself uses the `classify` mode for the
recheck before each rescue, so the mode stays when those tests move to Rust.

`callback-conformance` is the exception to "delete the TypeScript logic". The
old command stays until the release notes have announced the change. The runner
in `run_callbacks.ts` stays because the worker still uses it. The existing Deno
cases run against both (bar the unspawnable fixture hook, which injects a
TypeScript seam and has a Rust twin in
`container/vibecoder/src/callback_conformance.rs`), and
`worker/deno/tests/callback_conformance_rust_test.ts` compares them. The Rust
command prints its report to stdout even when it fails. Moving the tests to Rust
is a later PR of this port.

### Starting a process

`container/vibecoder/src/start_process.rs` starts the Rust program's processes:
a caller's program from a group with a time limit, and the crate's own short
tools through `helper`, from a fixed list with a ten-second limit. The one start
outside it is the operator-configured callback hook in `run_callbacks.rs`, which
has its own time limit. `container/vibecoder/clippy.toml` disallows
`std::process::Command::new` elsewhere, and the clippy step in
`validate-scripts.yml` fails on it.

A caller names a group, which has a fixed list of programs:

| Group         | Program |
| ------------- | ------- |
| `gh`          | `gh`    |
| `git`         | `git`   |
| `python-gate` | `uv`    |

It also gives a time limit. The environment starts empty and gets only the names
on the common list (`PATH`, `HOME`, the proxy variables, tool homes, the worker
image's telemetry and update switches such as `DO_NOT_TRACK`, and similar) and
on the group's list, plus names the caller passes explicitly.

At the time limit the starter stops the program's descendants and its process
group. On Linux it first makes itself the adopter of orphans
(`prctl(PR_SET_CHILD_SUBREAPER)`), so a daemon that left both its parent and its
process group becomes the starter's child and is stopped too, whatever it did to
its environment or session. Some processes keep running after the limit: such a
daemon on macOS and Windows; one started by a callback hook that
`run_callbacks.rs` runs (that process runs several hooks, so it adopts nothing);
and one running as another user, which the starter cannot signal and names on
stderr. While it waits, the starter on Linux also reaps each adopted process that
exits. The crate's only `unsafe` code is the starter's two Linux calls, `prctl`
to adopt orphans and `waitpid` to reap them; other `unsafe` code fails the build
unless it carries its own `allow` or `expect`, because the crate denies
`unsafe_code`.

```mermaid
flowchart LR
    C["caller: group, program,<br/>time limit"] --> L{"program on the<br/>group's list?"}
    L -->|no| R["refused, named<br/>(exit 126)"]
    L -->|yes| P["start with the<br/>built environment"]
    P -->|finishes| E["its own exit status"]
    P -->|time limit| K["TERM, 5 s, KILL<br/>process and children<br/>(exit 124)"]
```

A start either passes the caller's stdin, stdout and stderr on (`start`), or
runs in a directory the caller names with no stdin and keeps both streams
(`capture`, Issue #6369); `vibecoder release-notice` and `release-check` read
`git` and `gh` that way. Both use the same list, environment and time limit.

To add a program or a group, edit the table in `start_process.rs`: the program's
bare name (a path is refused) and the environment names it needs, and no more.

Inside the worker container, `mod.ts` makes `spawnGh` and `runGitCommand` start
`gh` and `git` through `vibecoder start-process`; their policy stays in
TypeScript. On a host, and in scripts that do not start through `mod.ts`, they
start the program directly: the starter is switched on only in the container
image. Deno still runs with an unrestricted `--allow-run`, so the other programs
the TypeScript worker starts are not yet limited by this list.

## 🔌 Adding a CI Log Provider

When a PR's CI fails, the worker feeds an authoritative log excerpt into the
`{{PR_FAILURE_ACTIONS}}` slot of the `ci_fix` prompt. **GitHub Actions is the
built-in default provider** — every repo gets job logs with no configuration.
External CI/CD systems plug in through the `CiLogProvider` extension point in
`worker/deno/lib/ci_log_provider.ts`.

> **Which repository does your provider belong in?**
>
> A provider belongs *here* only when this project itself runs on that CI
> system — GitHub Actions qualifies, because this repository's own CI is
> GitHub Actions. A provider for the CI system **one deployment happens to
> use** is a private extension and belongs in that deployment's own
> repository, not in the shared tree. Core provides the extension point; it
> does not learn what is plugged into it.
>
> See [Private Extensions](PRIVATE-EXTENSIONS.md) for the configuration-only
> extension surface, and for the two reasons an out-of-tree provider cannot
> register itself today. The sibling configuration-only extension point —
> a label mapped to a prompt template on the operator's own host — is
> [Custom Label Prompts](CUSTOM-PROMPTS.md).

```mermaid
flowchart TD
    F[Failing PR check] --> C{"Repo configures<br/>ciProviders?"}
    C -- yes --> D[runPrFailureActions]
    D --> R["Registry: getCiLogProvider(id)"]
    R --> M["provider.matches(ctx)"]
    M --> L["provider.fetchLog(ctx)"]
    L --> X{Excerpt?}
    C -- no --> B["resolveCiLogProvider(ctx)<br/>→ built-in github-actions"]
    B --> X
    X -- yes --> P["{{PR_FAILURE_ACTIONS}} in ci_fix prompt"]
    X -- "no / error" --> W["Warn: no excerpt<br/>(annotations only)"]

    style P fill:#2d6a4f,stroke:#1b4332,color:#fff
    style W fill:#bc4749,stroke:#7a2f30,color:#fff
```

To add a provider:

1. Create `worker/deno/lib/ci_provider_<name>.ts` exporting a `CiLogProvider`:

   ```typescript
   export const myCiLogProvider: CiLogProvider = {
     id: "my-ci",
     // Can this provider resolve a log for this failing check?
     matches: (ctx) => ctx.providerConfig?.provider === "my-ci",
     // Fetch a bounded root-cause excerpt. Never throws.
     fetchLog: async (ctx) => ({
       ok: true,
       value: {
         providerId: "my-ci",
         buildId: "42",
         url: "https://my-ci.example.com/build/42",
         status: "failed",
         logText: await fetchTail(ctx),
       },
     }),
   };
   ```

2. Register it with `registerCiLogProvider(myCiLogProvider)` — the one
   built-in registers itself at the bottom of `ci_log_provider.ts`. Ids are
   unique; re-registering one throws so a clash fails loudly. Registering in
   core is for CI systems this project runs on, and
   `tests/ci_log_provider_core_only_test.ts` fails if anything else is added
   here; see the note above.
3. Configure it per repo via `repo_config.<owner/repo>.ciProviders` (see
   [Per-repository configuration](CONFIGURATION.md#-per-repository-configuration)).

Contract notes:

- `fetchLog()` **never throws** — return `{ ok: false, error }` instead.
- `ctx.targetUrl` may be **attacker-influenceable**: in issue mode it comes
  from an issue body anyone can write. Treat it as a hint, derive what you
  fetch from your own configured base, and return in `CiLogExcerpt.url` only a
  URL you built yourself — the renderer puts that URL in the prompt outside
  the untrusted fence, and core cannot validate a host it knows nothing about
  (Issue #986).
- Never return a successful excerpt with empty `logText`: the dispatcher
  rejects it as an explicit error so degraded fix quality is visible rather
  than silent.
- Cap `logText` at the provider's own byte limit; the renderer caps again at
  16 KiB per excerpt.
- The dispatcher (`pr_failure_actions.ts`) needs **no edit** to gain a new
  provider.

## ▶️ Running Deno Commands

Commands can be executed directly:

```bash
# Get version information
deno run --allow-env worker/deno/mod.ts version

# Assess issue clarity
deno run --allow-env worker/deno/mod.ts assess-clarity \
  --title "Fix bug" \
  --body "Description"

# List available commands
deno run --allow-env worker/deno/mod.ts help
```

## 🤖 Standard Workflows Provisioned by `setup workflow-sync`

`setup workflow-sync` audits each monitored repository against the
canonical workflow specifications in
`worker/deno/lib/workflow_definitions.ts` and raises an issue for every
spec whose detection patterns are absent. Each spec ships with a ready-to-paste
template, so a newly onboarded repo inherits the same CI baseline as
the rest of the fleet.

Universal specs (applied to every repo regardless of language) include:

- **`gitleaks`** — secret scanning on every PR.
- **`semgrep`** — SAST scanning on every PR.
- **`markdown-lint`** — runs `markdownlint-cli2` (pinned to an exact
  version) against the same `.markdownlint-cli2.jsonc` configuration used
  locally by `quality.sh`, on every PR. Only this repository's own
  `.github/workflows/markdown-lint.yml` keeps the Mermaid check.

The two dependency-update specs that open pull requests also carry
App-token templates, used only for workflows the operator selected in
`app_token_workflows`; see [GitHub App Identity](GITHUB-APP-IDENTITY.md).

Language-specific specs cover Rust, Deno, Node, Java, and Bash projects;
see `WORKFLOW_SPECS` in `workflow_definitions.ts` for the complete list.
Templates that run a project tool from the checkout root require a matching
root marker before workflow sync files an issue. Cargo specs require a root
`Cargo.toml`; Rust reported only by GitHub's language byte counts is not
enough. Repository-wide scans remain eligible for nested projects: ShellCheck
scans `.` and Java Dependency Check uses `path: .`. Java dependency updates
use Dependabot's root `/` directory and are split by build system: the Maven
variant (`java-dependency-updates`) requires a root `pom.xml`, and the Gradle
variant (`java-gradle-dependency-updates`) requires a root `build.gradle` or
`build.gradle.kts`. Each variant files only its own Dependabot ecosystem entry,
so a repository with both build files needs both `updates` entries in one
`.github/dependabot.yml`. A spec marked `dependabotConfig: true` (the npm,
Maven and Gradle dependency-update specs) is filed with `.github/dependabot.yml`
as its path rather than under `.github/workflows/`. Its body tells the
implementer to merge the `updates` entry into any existing `updates:` list, and
it carries neither the pins rule nor the workflow-file checks. The auditor also
reads `.github/dependabot.yml` (then `.yaml`) when it evaluates such a spec,
matching it only on its
`package-ecosystem` entry (`dependabotConfigPatternGroups`) so a "Dependabot"
comment cannot satisfy another ecosystem's spec. A `package-ecosystem` entry in
a file under `.github/workflows/` does not count, because Dependabot never reads
its configuration there; such a spec is satisfied in a workflow file only by
real update tooling such as Renovate.
The auditor uses the complete root file inventory, so Deno taking precedence
over Node during language selection cannot hide an existing `package.json`.
Older language results without that inventory trigger a root-contents fetch;
a failed fetch fails the audit before reconciliation. Existing workflow files
are left in place. Trusted generated requests for known inapplicable
root-project specs are closed with the reason, including when GitHub no longer
reports their language. On each run, an open request with a fleet-authored
automatic closing comment is recognised as reopened, left open and logged.
A failed comment read leaves that request open and fails the repository's sync
before filing issues; other candidates may already have been closed. A request
the fleet closed for a missing root marker, or as not applicable (a public-only
spec such as `dependency-review` on a private repo), no longer suppresses filing
when the marker returns or the repository goes public. When the repository's
visibility cannot be read, public-only requests are left open and named as not
checked. `setup workflow-sync` has
no dry run. Use
`purge-stale-workflow-issues --dry-run` to report the same eligible root-marker
closures as not applicable.

### Ubuntu advisory guard rollout

The catalogue's credentialed Ubuntu templates provision
`.github/scripts/ensure-ubuntu-security-floors.sh` alongside their YAML. The
guard's implementation lives in that script; `ubuntu_security_workflow.ts`
renders it verbatim into workflow-sync requests and validates the workflow
structure. The affected placements are:

| Template | Guard placement |
| --- | --- |
| Cargo and Deno PAT dependency updates | Immediately after checkout, before dependency tools and PR creation |
| Both App-token update variants | After checkout in the preparation job, and after checkout in `propose`, before patch application and token minting |
| Cargo and npm advisory trackers | After checkout in `track`, before tool setup and issue-writing steps |
| Deno advisory tracker | After the `candidate` checkout, running the candidate repository's provisioned script before the pinned VibeCoder tool checkout |
| Cargo and Deno quality templates | After checkout, before project tooling and the later Codecov credential |

Workflow sync files requests; it does not directly write target files. New
repository requests bundle the guard and dependent workflow. For existing
repositories, the audit checks contributing workflow files structurally and
compares the installed script with the canonical contents. Missing or outdated
assets and unsafe guard placement or failure handling produce an upgrade
request for secret-bearing or write-granted Ubuntu jobs and App preparation
jobs. A built-in read-only GitHub token alone does not select an otherwise
unguarded job; explicitly guarded jobs remain checked. Other operating systems
and job containers stay outside this Ubuntu
host guard; unknown runner expressions are reported as unverifiable when the
job requires inspection.

Security rollout requests start with
`<!-- vibe-ubuntu-security-floors version="2" -->`. They cover a missing guarded
workflow, or an existing one with a guard gap. Only a fleet-authored request with
that leading marker suppresses a repeat of the same spec's request. Older capability
requests, including closed version-1 security requests, do not suppress it.
Version 2 carries the sudo and curl follow-up floors for Ubuntu 22.04/24.04
and the sudo floor for 26.04. When an existing workflow
lacks only some other capability, its request carries no marker, and any earlier
fleet request for that workflow, open or closed, still suppresses it. The existing
workflow-sync tags remain intact for applicability reconciliation. Repeated
syncs suppress current requests; a subsequent healthy audit needs no request.

Partial requests are also grouped across specs by repository, workflow path and
missing capability (Issue #6567). A capability that an open fleet partial
request already covers for the same files is not requested again; for the guard,
that request must carry the current rollout marker. An independently missing
capability is still requested, subject to the per-spec rule above, and its body
says `Tracked separately: … (#N)`. The request also stands down when one open
fleet pull request changes all the files it would name.

The Ubuntu verification-host template embeds the same canonical script before
its privileged prerequisite installs and checkout. After editing the asset,
run `deno run --allow-read --allow-write infra/cloudformation/sync-ubuntu-security-guard.ts`
from the repository root and commit the regenerated template. The rendered
bootstrap regression checks the embedded contents and fail-closed ordering;
Debian container maintenance remains separate.

Commit the guard and workflow changes together. If separate PRs are necessary,
land the guard first and then its consumers. Keep the guard unconditional and
fail closed, except an optional Cargo job may use `hashFiles('Cargo.toml') != ''`
when every later step retains the same condition as a top-level AND term. A
status override must retain `success()` or
`steps.ubuntu_security_floors.outcome == 'success'` as a top-level AND term,
without an OR bypass. Write a condition bare or as exactly one `${{ }}`: GitHub
reads any character outside the wrapper, even a trailing newline, as text, which
makes the condition always true, so the audit refuses that form. Use the guard
outcome for notifications of later tool failures; normal job success would suppress them.
Do not move credentials into the guard step or broaden job permissions.

```mermaid
flowchart LR
    A[Workflow sync audit] --> B[Request with canonical script and YAML]
    B --> C[One commit, or script first]
    C --> D[Checkout]
    D --> E[Package floor guard]
    E -->|passed| F[Tooling, patch, token or notification]
    E -->|failed| G[Stop affected job]
```

`stSoftwareAU/GRQ-AutoTrader#10017` and
`stSoftwareAU/GRQ-AutoTraderBackTesting#856` already carry the canonical script
and guard their own hosted jobs. AutoTrader's checkout-free `company-icons.yml`
report job is tracked there as `stSoftwareAU/GRQ-AutoTrader#10027`. Any other
monitored repository is covered by the configured fleet setup's workflow-sync
pass once this catalogue revision is deployed:

```bash
deno run --allow-all worker/deno/setup/setup_cli.ts workflow-sync \
  --config-path /path/to/existing/fleet-config.json
```

That pass audits the repositories in the existing configuration and files
target-repository requests through the normal sync mechanism. Apply the
bundled files in each target's own PR, retain its checks and permissions, and
rerun sync to audit adoption. This path changes no live credential, App policy
or external configuration. The catalogue's local tests are not downstream
hosted-run evidence.
Package inventories also do not establish that already-running runner or
daemon processes have restarted onto patched code; prefer patched hosted
images and record process/image verification separately. See
[Security](../SECURITY.md#ubuntu-advisory-package-floors-in-credentialed-ci).

### Pins are resolved when the issue is filed, and the body says so

The catalogue in `pinned_actions.ts` is the **fallback floor**, not the value
an issue hands a human. `setup workflow-sync` therefore calls
`resolveActionPins()` **once per sync run** — the pins do not vary by
repository — and renders every missing- and partial-workflow body through
`applyResolvedPins()`, so each `uses:` line carries the highest upstream
release that has aged past `VIBE_BUMP_QUARANTINE_HOURS` rather than whatever
SHA the catalogue was last edited with. The resolution is **lazy**: a run
that renders no body — for example, a repository whose sync issues have all
been filed already — issues no lookup at all.

An action whose lookup fails keeps its catalogue SHA and emits exactly one
`[workflow-sync] pin resolution failed: <action> — <reason>` line, so a stale
pin is loud rather than silent — grep the setup log for that prefix. The
`<reason>` carries the failure `gh` reported (an HTTP 403, a missing binary),
and a wedged lookup is bounded by the resolver's own timeout, since nothing
else on the setup `gh` path applies a deadline.

A pin the resolver could not have produced — a malformed SHA in a
caller-supplied map — is a different class: `applyResolvedPins` throws, and
the sync reports that repository as **failed** rather than filing a stale
template or quietly filing nothing.

Because the YAML the body carries is final, the workflow bodies (missing and
partial) tell the implementer what to do with it:

- **copy it verbatim** — no value in a template is repository-specific, and
  the body says so rather than leaving the implementer to guess which strings
  are placeholders;
- **copy the pins as given** — do not re-resolve, bump or reformat them; and
- **the checks the committed file must pass**, rendered from the `label` of
  every `WORKFLOW_FILE_CHECKS` entry in
  `worker/deno/lib/workflow_file_checks.ts` — the same file-scoped checks the
  Actions audit and `quality.sh` run, so a check added there reaches every
  workflow body the next sync files.

A Dependabot-config body carries only the verbatim rule and the merge
instruction: a Dependabot configuration has no `uses:` pins and no workflow-file
checks.

The same table is the pre-PR gate a worker run is held to: before `gh pr create`
[`changed_workflow_gate.ts`](../worker/deno/lib/changed_workflow_gate.ts) runs
every check over the `.github/workflows/` files the branch added or changed and
blocks the PR on any finding the branch **introduced** — a finding already
present in the base commit's version of the same file is the idle-task audit's
business, not this PR's (Issue #2043) — so a workflow the run embellished never
reaches the repository — see
[Issue processing § Changed workflow files](workflows/issue-processing.md#-changed-workflow-files-are-checked-before-the-pr).

```mermaid
sequenceDiagram
    participant S as setup workflow-sync
    participant R as resolveActionPins
    participant G as gh api
    participant T as target repo issue
    S->>R: once per sync run (lazily, before the first body)
    R->>G: releases (drafts and pre-releases filtered)
    R->>G: commits/<tag> → sha
    R-->>S: pins + failures (one log line each)
    S->>S: applyResolvedPins(template)
    S->>T: body: resolved YAML + How to apply (workflow: verbatim, pins, checks — Dependabot config: verbatim, merge)
```

### Security specs tell the human how to make the check block merges

Adding a workflow only makes its scan advisory — a red run reports and the
PR merges anyway. So every issue raised for a `category: "security"` spec
(missing **and** partial-match) carries a "Make this scan block merges"
section built by
`worker/deno/lib/required_status_check_guidance.ts`: the check
name derived from the spec's own template (`Gitleaks / gitleaks`), where to
add it (Settings → Rules → Rulesets → Require status checks to pass), and
that both the **default-branch** ruleset and the `milestone/**` ruleset need
it — a ruleset covering the default branch alone leaves every milestone PR
merging unblocked. The section states plainly that a **human** must make the
change: the worker's token is deliberately denied ruleset permissions, so it
cannot and must not. Quality and dependency-update specs are unaffected.
The prose sits above the deduplication tag and does not change it, so no
existing issue is re-filed.

### Pinning third-party actions in templates

Every emitted template references third-party CI components by immutable
digest — a 40-character commit SHA for actions, a `@sha256:` digest for
container images. A mutable `@v4`, `@main`, `@master`, or `@stable` ref
would let whoever hijacks the upstream tag (or pushes to its default
branch) run code in every repository that adopted the template, in
several cases with an org-level PAT or a CI token in scope.

When you add or bump a template:

- Take the ref from `pinnedAction("owner/repo")` in
  `worker/deno/lib/pinned_actions.ts` — never hard-code a `uses:` value.
  Adding a pin there is the only way to reference a new action; the
  helper throws for an unrecorded one.
- Bump the SHA and the `version` label together, honouring the 24-hour
  supply-chain quarantine for external dependencies.
- The catalogue is the **fallback floor**, not the final emitted value:
  `resolveActionPins()` in `worker/deno/lib/action_pin_resolver.ts` resolves
  each entry to the highest upstream release that has cleared
  `VIBE_BUMP_QUARANTINE_HOURS`, and falls back to the recorded SHA with one
  `[workflow-sync] pin resolution failed:` line. `applyResolvedPins()` then
  rewrites the rendered template's `uses:` lines, and `workflow-sync` calls
  both when it files an issue (see below), so `pinnedAction()` on its own
  still renders the catalogue SHA but no issue body carries it unresolved.
- Mark an entry `resolution: "catalogue"` only when there is no stable
  release series to resolve it against — an entry deliberately pinned to a
  branch HEAD, or an upstream that cuts no `MAJOR.MINOR.PATCH` release at
  all — and say which, in a source comment.
- Actions that read their behaviour from the ref name
  (`dtolnay/rust-toolchain@stable`, `taiki-e/install-action@<tool>`) need
  an explicit `toolchain:` / `tool:` input once pinned, because a SHA
  carries no name.

`worker/deno/tests/workflow_definitions_test.ts` iterates the whole
`WORKFLOW_SPECS` catalogue and fails on any unpinned ref, untagged
container image, or drift between the emitted Semgrep template and this
repository's own `.github/workflows/semgrep.yml`.

### Templates must pass the fleet's own GitHub Actions audit

The [GitHub Actions audit](GITHUB-ACTIONS-AUDIT-SCAN.md) scans every
monitored repository — including the ones the fleet has just provisioned.
A template that does not meet the audit's own bar therefore files findings
against workflows the fleet itself wrote, which is exactly what happened
before Issue #1639. Every emitted template now carries:

- an explicit `pull_request` branch list, `[Develop, main, milestone/*]` —
  a GitHub `*` never matches a `/`, so the old `["*"]` skipped every
  `milestone/<slug>` PR;
- `persist-credentials: false` on every `actions/checkout` except the
  Semgrep template's, including the two dependency-update templates, so the
  job token is not left in `.git/config` for a later step to read. Those
  dependency-update templates do not need the checkout credential because
  `peter-evans/create-pull-request` pushes with its own `token` input. The
  Semgrep template keeps its read-only `contents: read` token because
  `semgrep ci` fetches the pull request head, which a private repository
  refuses without it (Issue #6292), and it runs with `--no-suppress-errors`
  so a failed scan fails the check;
- a `concurrency:` group of `${{ github.workflow }}-${{ github.ref }}`
  with `cancel-in-progress: true`;
- `timeout-minutes:` on every job — 10 for scan and quality jobs, 20 for
  dependency-update jobs that open a PR;
- an exact version pin on every `run:` install the audit's install-pin
  pre-filer covers — npm, npx, gem and cargo (a `run:` install is not a
  manifest, so no dependency manager applies the 24h quarantine to it).
  A cargo install also passes `--locked`, for example
  `cargo install --locked <crate> --version x.y.z`;
- `set -euo pipefail` at the top of every multi-line `run:` block, so a
  failing command mid-block cannot vanish into a green step;
- a trailing `# <version>` comment on every SHA-pinned `uses:`, rendered by
  `pinnedAction()` — a bare 40-character SHA tells neither a reviewer nor
  the audit's stale-pin check which release it names.

```mermaid
flowchart LR
    T["workflow_definitions.ts<br/>templates"] --> R["Provisioned repo<br/>.github/workflows/"]
    R --> A["GitHub Actions audit<br/>native pre-filers"]
    T --> C["workflow_template_audit<br/>_conformance_test.ts"]
    C --> K["WORKFLOW_FILE_CHECKS<br/>(15 file-scoped checks)"]
    K -. "adapts the same<br/>pure scanners" .-> A
    style C fill:#2d6a4f,stroke:#1b4332,color:#fff
```

`worker/deno/tests/workflow_template_audit_conformance_test.ts` renders
every template and runs `WORKFLOW_FILE_CHECKS`
(`worker/deno/lib/workflow_file_checks.ts`) over the result, on both
`Develop` and `main`. That table is the single ordered list of the audit
checks a **template** can be held to — every check decidable from the
workflow file alone, without a repository around it: thirteen native pre-filers
(`action_pin_scanner`, `workflow_permissions_scanner`,
`workflow_trigger_scanner`, `checkout_persist_credentials_scanner`,
`milestone_branch_filter_scanner`, `ci_install_pin_scanner`,
`dependency_age_workflow_scanner`, `run_injection_scanner`,
`artifact_upload_scanner`,
`gitleaks_drift_scanner`, `semgrep_token_drift_scanner`,
`node_runtime_pin_scanner`, `unattended_workflow_scanner`) plus the two
workflow-hygiene rules `quality.sh` applies to this repository's own
workflows — multi-line `run:` opens with
`set -euo pipefail`, and one pinned SHA carries one version comment
(`workflow_hygiene_check.ts`). Each entry is a thin adapter over the pure
scanner the audit template already calls, so no scanner logic is
duplicated, and a table test asserts the exact fifteen ids so a check cannot
be dropped by accident. Any finding fails the test — and `quality.sh` — so
a scanner change and the templates cannot drift apart unnoticed.

The audit's remaining checks are absent by construction: runner deprecation
reads recent run logs, gitleaks PR coverage reads recent pull requests,
action advisories query the GHSA database, and the repository-settings and
worker-token-privilege scans read repository state. `checkLinterInCI` is the
near miss — it reads workflow text, but it takes a repo path and answers a
repository-level question ("does *this repo* run a linter in CI"), which no
single template can decide.

Two of the pre-filers only act on workflows the classifier rates
`test`/`high`, which the dependency-review, java-dependency-check and
shellcheck templates are not, so the branch-filter and push-trigger rules are
additionally asserted over the whole catalogue, as is the trailing
`# <version>` comment on every SHA-pinned `uses:` — the text the audit's
stale-pin check reads.

The branch-filter, credential-persistence and
concurrency/timeout rules are also stated in
`prompts/workflow_setup/prompt.md` ("CI Hardening Defaults") so
agent-generated workflows match the deterministic templates.

## 🧹 Maintenance Commands

A small set of commands target one-off operator workflows rather than the
main scan/issue/PR loop. They are registered alongside the regular
commands and run via `deno run worker/deno/mod.ts <name>`.

### `purge-stale-workflow-issues`

Re-audits each configured repo (or a single repo passed via `--repo`)
and closes open, fleet-authored issues carrying a workflow-sync deduplication tag —
`<!-- vibe-coder:workflow-sync:<specId> -->` or
`<!-- vibe-coder:workflow-sync:partial:<specId> -->` — when the known spec
is present, is public-only on a private repo, or requires a root-project
marker that is absent. Root markers are `Cargo.toml`, `deno.json` or
`deno.jsonc`, `package.json`, and `pom.xml`, `build.gradle` or
`build.gradle.kts`, depending on the spec. Missing markers make a spec
inapplicable even if its language no longer appears in GitHub's language
counts. An open request with a fleet-authored automatic closing comment (now
present, private repo or missing root marker) was reopened: it is left open and
logged, by the command and the weekly audit alike. If its comments cannot be
read, the request is left open and reported as a failure. Other candidates may
still be closed. A request closed for a missing root marker, or as not
applicable on a private repo (a public-only spec), no longer suppresses
workflow-sync filing when the marker returns or the repository goes public.
When the repository's visibility cannot be read, public-only requests are left
open and named as not checked.
During sync, a failed reconciliation
comment read fails that repository's sync before filing issues. The command never
changes workflow files.

```bash
# Dry run across all configured repos
deno run --allow-all worker/deno/mod.ts \
  purge-stale-workflow-issues --dry-run

# Single-repo run that actually closes issues
deno run --allow-all worker/deno/mod.ts \
  purge-stale-workflow-issues --repo owner/repo
```

The command is intended as a one-off cleanup after improvements to the
workflow auditor. Regular `workflow-sync` also reconciles trusted requests
whose root-project markers are absent, and the weekly GitHub Actions audit runs
this re-audit too (Issue #6567).

### `audit-default-branch-rulesets`

Read-only sweep of the default-branch **ruleset** decision. For every repo it
prints what the setup-time sync **would** do — `create` / `update` the worker's
`Vibe Coder default branch` ruleset, `delete` its own stale one from a
direct-push branch, or skip (`direct-push-branch`, `opted-out`,
`existing-ruleset`, `no-reported-checks`) — as a Markdown table. Nothing is
written. See [MERGE.md → Never lock a direct-push branch](MERGE.md#never-lock-a-direct-push-branch)
for the decision.

```bash
# Every non-archived repo of an organisation (no .config.json needed)
deno run --allow-all worker/deno/mod.ts \
  audit-default-branch-rulesets --org stSoftwareAU

# A hand-picked list, or (with neither flag) the configured monitored repos
deno run --allow-all worker/deno/mod.ts \
  audit-default-branch-rulesets --repos owner/a,owner/b
```

## 📝 Prompt Templates

Prompts sent to Claude are stored as markdown templates in the `prompts/` directory. For a short summary of **the goal of each prompt type** (issue, planning, planning_critique, question, PR feedback, spelling fix, CI fix, coding guidelines, grill-me, workflow_setup, and the idle-task scans — security_scan, best_practices, test_audit, github_actions_audit, supply_chain_readiness, supply_chain_detection), see [Prompt goals (summary)](PROMPTS.md). The full prompt text is in the repo only.

Each directory under `prompts/` holds exactly one editable `prompt.md`, which
the worker loads at runtime. Edit it in place — git history is the record of how
it evolved (`git log -p prompts/<type>/prompt.md`).

```mermaid
graph TD
    root["📝 prompts/"]

    cg["coding_guidelines/<br/>prompt.md"]
    iss["issue/<br/>prompt.md"]
    plan["planning/<br/>prompt.md"]
    pc["planning_critique/<br/>prompt.md"]
    prf["pr_feedback/<br/>prompt.md"]
    qst["question/<br/>prompt.md"]
    sf["spelling_fix/<br/>prompt.md"]
    cf["ci_fix/<br/>prompt.md"]
    gm["grill-me/<br/>prompt.md"]
    ws["workflow_setup/<br/>prompt.md"]
    ss["security_scan/<br/>prompt.md"]
    bp["best_practices/<br/>prompt.md"]
    ta["test_audit/<br/>prompt.md"]
    gaa["github_actions_audit/<br/>prompt.md"]
    scr["supply_chain_readiness/<br/>prompt.md"]
    scd["supply_chain_detection/<br/>prompt.md"]

    root --> cg
    root --> iss
    root --> plan
    root --> pc
    root --> prf
    root --> qst
    root --> sf
    root --> cf
    root --> gm
    root --> ws
    root --> ss
    root --> bp
    root --> ta
    root --> gaa
    root --> scr
    root --> scd

    style root fill:#5c4d7d,stroke:#3c2f5a,color:#e0d6f0
    style cg fill:#40916c,stroke:#2d6a4f,color:#fff
    style iss fill:#3a86ff,stroke:#023e8a,color:#fff
    style plan fill:#2a9d8f,stroke:#1a7a6e,color:#fff
    style pc fill:#1d7874,stroke:#125653,color:#fff
    style prf fill:#e85d04,stroke:#dc2f02,color:#fff
    style qst fill:#f4a261,stroke:#e08c3e,color:#000
    style sf fill:#8338ec,stroke:#5a189a,color:#fff
    style cf fill:#e63946,stroke:#c5233c,color:#fff
    style gm fill:#f72585,stroke:#b5179e,color:#fff
    style ws fill:#264653,stroke:#1a2c33,color:#fff
    style ss fill:#9d0208,stroke:#6a040f,color:#fff
    style bp fill:#6a994e,stroke:#386641,color:#fff
    style ta fill:#bc4749,stroke:#7a2f30,color:#fff
    style gaa fill:#005f73,stroke:#003845,color:#fff
    style scr fill:#7f5539,stroke:#583e28,color:#fff
    style scd fill:#52489c,stroke:#36306b,color:#fff
```

> **📌 Versioning was removed (Issue #844):** prompts used to be immutable
> `vN.md` files, which only made sense while the repo was private and history
> travelled in a zip. The repo is public, so git history is the record. Edit
> `prompts/<type>/prompt.md` directly; reference it in documentation by that
> path or by the directory alone, never by a version number.

### A new idle-task scan prompt inherits the dedup contract

Every scan prompt that files judgement-bearing findings MUST carry **both**
dedup placeholders — `{{KNOWN_OPEN_FINDING_IDS}}` (finding-id markers) and
`{{OPEN_ISSUE_TITLES}}` (every open issue as `#<number> — <title>`) — and MUST
instruct the model to **skip silently**, without commenting or cross-linking,
any candidate either list already covers. Both lists are fetched **repo-wide**:
a duplicate is a duplicate whatever label the open issue carries, and scoping
either query to the scan's own label is the defect that re-filed a finding
already open under `needs-human`. Both are bounded, so the prompt must also say
that an absent entry is not proof of novelty. Copy the contract from
[Cross-label dedup](IDLE-TASK-FRAMEWORK.md#cross-label-dedup--the-open-issue-title-list),
not from whichever sibling prompt happens to be open in the next tab —
`worker/deno/tests/idle_task_scan_dedup_conformance_test.ts` and
`worker/deno/tests/dedup_placeholder_docs_test.ts` fail a template or a doc that
skips it.

### Phase-scoped coding-guidelines layers

Not every phase writes code, so not every phase loads every rule
(Issue #2574). `prompts/coding_guidelines/prompt.md` stays one file — one home
per rule, one input to `computeStaticPromptHash()` — and marks each block that
only some phases need:

```markdown
<!-- guidelines-layer: code -->

## Unit Tests vs Benchmarks
...

<!-- /guidelines-layer -->
```

Unmarked text is the **core** layer. A `commit` block adds the rules for
running commands and committing; a `code` block adds the rules for writing,
testing and shipping code. `CODING_GUIDELINES_LAYER_BY_PHASE` in
`lib/prompt_builder.ts` is the one table that says which layer each phase
loads:

| Layer | Phases | Adds |
|-------|--------|------|
| `core` | `planning`, `planning_critique`, `question`, `grill_me` | — |
| `commit` | `spelling_fix` | Non-interactive execution, streaming reads, commit safety, run-id trailer |
| `code` | `issue`, `ci_fix`, `pr_feedback`, `merge_conflict`, custom PR, `workflow_setup` | Everything else: Deno tooling, docs, tests, E2E, benchmarks, performance, internal-dependency fixes, bash portability, dependency bumps |

The marker lines never reach a prompt. An unknown layer, a nested or stray
marker, or a block left open fails the build rather than silently dropping or
leaking a rule. When you add a section, leave it unmarked if a read-only
phase needs it; mark it `code` or `commit` only when it governs editing,
testing or committing. `worker/deno/tests/coding_guidelines_layers_2574_test.ts`
pins which headings each phase gets.

Because one layer spans several run types, a sentence about what the worker
does must hold for every run that loads it — see **Scope a rule to the runs
it is true for** in
[CODING-STANDARDS.md](../CODING-STANDARDS.md#prompt-engineering-guidance).

### Per-model coding-guidelines overlays

The shared `coding_guidelines` template is model-agnostic, so genuinely
model-specific working-style guidance lives in an **overlay** prompt type
(Issue #374). An overlay is an ordinary prompt directory named after
the agent identity it applies to:

| Directory | Applies to |
|-----------|------------|
| `prompts/coding_guidelines_<provider>/` | Every run of that provider (`claude`, `codex`, `gemini`) |
| `prompts/coding_guidelines_<provider>_<model>/` | That provider running that model (e.g. `..._claude_opus`) |

`buildCodingGuidelines()` takes an optional identity, resolves the
model-specific directory first and the provider-wide one second, and appends
the winning overlay **behind** the agnostic baseline inside the single
`<coding_guidelines>` wrapper. Rules:

- **No identity, or no directory for it → the baseline, byte for byte.** That
  is the default and the common path; an unknown identity never throws and
  never emits an empty heading.
- **A directory that exists but carries no `prompt.md` fails loud** — it was
  authored deliberately, so "no overlay" would mask the mistake.
- Identity ids are slugged to a single path segment (`[a-z0-9-]`), so a
  malformed provider id cannot escape `prompts/`.
- `skip_screenshot_check` repositories strip Playwright guidance from the
  overlay as well as the baseline.
- **The issue-prompt cache is not identity-aware.** `computeStaticPromptHash()`
  (`lib/prompt_builder_cache.ts`) keys the cached system prompt on the repo and
  the static templates alone, so `buildIssuePrompt()` is deliberately called
  with no identity — an overlay must never ride that path until the identity is
  folded into that hash, or one provider's cached system prompt would be served
  to another's run.

The shipped worked example is
[`prompts/coding_guidelines_claude/`](https://github.com/stSoftwareAU/VibeCoder/tree/main/prompts/coding_guidelines_claude).
Which observed behaviour justifies a given overlay is recorded in
[MODEL-AND-CACHING.md § Model-generation prompt tuning](MODEL-AND-CACHING.md#model-generation-prompt-tuning).

```mermaid
flowchart LR
    B["prompts/coding_guidelines/<br/>prompt.md — agnostic baseline"] --> W
    I["identity<br/>provider (+ model)"] --> O
    O["prompts/coding_guidelines_&lt;id&gt;/<br/>prompt.md — optional overlay"] -.appended when present.-> W
    W["&lt;coding_guidelines&gt; … &lt;/coding_guidelines&gt;"]
    style B fill:#40916c,stroke:#2d6a4f,color:#fff
    style O fill:#3a86ff,stroke:#023e8a,color:#fff
    style W fill:#5c4d7d,stroke:#3c2f5a,color:#fff
```

**CI fix enrichment**: The `ci_fix` template carries a
`{{PR_FAILURE_ACTIONS}}` placeholder. The worker substitutes an authoritative
CI log excerpt into that placeholder before invoking Claude — from a
configured provider or, failing that, from the
built-in GitHub Actions provider. See
[Adding a CI Log Provider](#-adding-a-ci-log-provider) for the extension point,
[Private Extensions](PRIVATE-EXTENSIONS.md) for building one outside this
repository, and the `ciProviders` row in
[Per-repository configuration](CONFIGURATION.md#-per-repository-configuration)
for the config schema.

**To update a prompt**: edit `prompts/<type>/prompt.md` in place and commit.

**To replace a prompt without publishing it**: map the phase's label to a
non-public file with `custom_label_prompts`
([Custom Label Prompts](CUSTOM-PROMPTS.md), key reference in
[Configuration](CONFIGURATION.md#%EF%B8%8F-custom-label-prompts)). The override is
validated at config load against the placeholders of the phase it replaces, and
each turn of a two-turn phase (`planning` / `planning_critique`, `quorum` /
`quorum_judge`) needs its own entry. The same key maps a **new** label to a
private prompt, which is the operator-side extension point the worked example
in [Custom Label Prompts](CUSTOM-PROMPTS.md#-worked-example--end-to-end) walks
through end to end.

**Traceability**: the execute phase logs the checkout's short commit hash, which
pins the exact prompt text a run used, and every phase logs the template file it
loaded — the operator's path when a mapping overrode it (Issue #849).

**Custom prompts directory**: Set the `PROMPTS_DIR` environment variable to override the default prompts location.

## 🔗 Shell Integration (Internal)

`run.sh` and `run.ps1` launch the worker container, which `exec`s Deno on the `run-entrypoint` driver inside it (— no bash on the runtime path). In the opt-in native run mode `run.sh` starts the same `run-entrypoint` driver directly on the host instead. The remaining shell tooling (e.g. `quality.sh`) invokes Deno commands directly (the `deno_bridge.sh` bash bridge was retired in Issue #97 — nothing sourced it):

- `deno run --allow-X worker/deno/mod.ts <command-name> [--arg value ...]`

> **Note:** All new logic should be added as Deno TypeScript commands, except code that must run without Deno, which is Rust in `container/vibecoder` or a small Python script (Issue #6235) — do not add business logic to shell scripts.

## 🧪 Running Tests

```bash
cd worker/deno
deno test --allow-read --allow-env --allow-run --allow-write --allow-sys=hostname
```

Tests use Deno's built-in test framework with explicit permissions. Each module has a corresponding test file (e.g., `lib/config.ts` → `tests/config_test.ts`).

Test pattern:

```typescript
import { assertEquals } from "@std/assert";

Deno.test("module - behaviour description", async () => {
  const result = await myFunction();
  assertEquals(result, expected);
});
```

### Prompt fence coverage (Milestone #130)

Every exported `build*Prompt` function under `worker/deno/lib` needs a row in
the matching `tests/fence_coverage_*_test.ts` suite: verifier, prompt builder,
processors or repair. These suites run through the existing `deno task test`.
The completeness test also runs through `deno task check:manifests`; it rejects
missing builders, stale entries, empty scans and row/allowlist overlap.

Use `makeCanary(field)` from `tests/support/untrusted_fence.ts` to put a distinct,
scrub-safe value in each reachable untrusted input. Render the real builder and
register its literal exported name with `runFenceCoverageRows`. The shared
assertion requires every canary to occur and every occurrence to sit inside
matched whole-line untrusted markers with the same valid boundary id. It rejects
unclosed, stray and mismatched markers too. This catches both duplicated text
outside an otherwise valid fence and inputs silently dropped during rendering.

If a builder already leaks, first find or file an open bug for that root cause,
then use `knownLeakRow` with its issue number. This records existing behaviour;
it does not repair the production prompt. A known-leak row must retain every
canary and fail the strict assertion; after the repair it fails until promoted
to a normal row. Assert currently protected canaries separately inside `render`
so an existing leak cannot conceal a regression in those fields. A builder
with no untrusted inputs instead needs a reasoned `NO_UNTRUSTED_INPUT` entry in
the completeness test.

Prove a new row by temporarily moving an input outside its fence, observing the
row fail, then restoring the production code before commit. Keep marker-parser
negative controls in `tests/untrusted_fence_helper_test.ts`.

### Stubbing the environment (Issue #378)

The suite runs both on a developer host and inside the worker container, and
the container exports its own runtime configuration — `WORK_DIR`,
`VIBE_IMAGE_AGENT_PROVIDERS`, `UPDATE_GH_USER_STATUS` — into
every `deno test` invocation run inside it. The quality gate's test stage is
the exception: it builds an allowlisted environment and withholds all three
(Issues #1281, #4328), so its suite sees a host run. A test that saves and
restores only *some* of the variables its code path reads inherits the rest
from the machine running it, so it passes on a host and fails in the container
(or worse, hides a genuine regression). Never hand-roll a per-variable
save/restore; use `tests/support/env.ts`:

- `withEnv(values, body)` — snapshot, replace and restore the named variables
  (`undefined` deletes one for the duration).
- `withCleanEnv(values, body)` — the same, plus every *other* variable the
  process carries is hidden for the duration, so the code path can only see
  what the test declared. Reach for this whenever the code path reads the
  environment directly.

```typescript
import { withCleanEnv } from "./support/env.ts";

Deno.test("checkImgbbAvailable - an unset key is unavailable, whatever the host exports", async () => {
  await withCleanEnv({ VIBE_IMGBB_API_KEY: undefined }, () => {
    assertEquals(checkImgbbAvailable(), false);
  });
});
```

Tests that spawn a subprocess have the same trap: `Deno.Command`'s `env` option
**merges** into the parent environment. Pass `clearEnv: true` alongside it so
the child sees exactly the variables listed and nothing else.
