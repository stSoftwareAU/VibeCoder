# 🔒 Containment — what the worker can and cannot reach

A Vibe Coder host is an **unattended appliance**. The worker runs inside a
container by default, and this document is the operator's statement of that
boundary: which host paths cross it, which deliberately do not, and what the
network looks like from inside.

> **Vibe Coder is allowed to control its workspace, but not the host.**

The philosophy behind the boundary is deliberately asymmetric — **generous
resources, strict boundary** (see
[Design Principles](../DESIGN-PRINCIPLES.md#generous-resources-strict-boundary)).
Inside its world the worker gets all the memory, CPU and disk it wants and runs
as fast as the runtime allows; resource-exhaustion attacks are out of scope
because run timeouts already bound a runaway cycle. All of the enforcement
effort goes into the boundary itself: what crosses it, and what never can.

The boundary is enforced at the OS/container level, not by prompts or
application policy — showed policy alone is not enough. The launcher (`run.sh` /
`run.ps1`) asks one audited Deno module,
[`container_launch.ts`](../worker/deno/lib/container_launch.ts), what to run and
runs exactly that, so code running _inside_ the container cannot broaden its own
mounts or capabilities. How the image itself is built and pinned is in
[Container Image](CONTAINER.md); this page is about the boundary around it.

```mermaid
flowchart LR
    subgraph host ["🖥️ Host — the operator's machine"]
        H1["~/Documents, ~/Desktop, ~/Pictures"]
        H2["~/.ssh, ~/Library, Keychain"]
        H3["container-runtime sockets"]
        M["✅ 4 host mounts"]
    end
    subgraph box ["🐳 Docker or Podman"]
        W["worker + agent"]
        P["egress proxy"]
    end
    M --> W
    H1 -. never mounted .-x W
    H2 -. never mounted .-x W
    H3 -. never mounted .-x W
    W -->|internal network| P
    P -->|allowlist, port 443| N["🌐 allowlisted hosts"]
    style M fill:#2d6a4f,stroke:#1b4332,color:#fff
    style W fill:#40916c,stroke:#2d6a4f,color:#fff
```

## Containment is mandatory

`container` is the default and the only run mode (Issue #4). Two host-mode
opt-ins once existed — `native` (the worker run directly on the host; Issues
4145, 4146 and 4148) and the macOS-only `seatbelt` (native under a
`sandbox-exec` profile,) — and both ran outside the containment boundary this
page describes: with host access, no mount set, no privilege reduction, and for
native no network boundary either. Issue #4 removed them. A `.config.json` (or
`VIBE_RUN_MODE`) that still names one fails loud with the removal explained and
never silently runs the container instead; a missing container runtime stays a
loud failure and never falls back to the host. The guarantees on this page are
the guarantees, with nothing to opt out to.

## The mount set

Seven mounts cross the boundary by default and nothing else — plus, only when an
operator configures `custom_label_prompts`, one read-only mount per directory
holding their prompt templates (Issue #850). Three host resources are exposed —
the worker's own checkout, its logs and its configuration — plus two
runtime-managed named volumes for the worker's workspace, plus one credential
sub-directory per credential the worker actually uses: `gh`, and one per
_enabled_ coding-agent provider:

| Source                                | In container                                    | Mode |
| ------------------------------------- | ----------------------------------------------- | ---- |
| the worker checkout                   | `/workspace`                                    | `ro` |
| volume `vibe-work`                    | `/home/vibe/auto-issue-work`                    | `rw` |
| volume `vibe-approval-state`          | `/home/vibe/auto-issue-work-approval-state`     | `rw` |
| volume `vibe-agent-state`             | `/home/vibe/auto-issue-work-agent-state`        | `rw` |
| the worker log directory              | `/home/vibe/logs`                               | `rw` |
| staged `.config.json` dir             | `/home/vibe/.vibe-coder/run-config`             | `ro` |
| `…/credentials/gh`                    | `/home/vibe/.vibe-coder/credentials/gh`         | `ro` |
| `…/credentials/<provider>` (staged copy, see below) | `/home/vibe/.vibe-coder/credentials/<provider>` | `ro` |
| each `custom_label_prompts` directory | `/home/vibe/.vibe-coder/custom-prompts/<n>`     | `ro` |

- **The checkout is the worker's own code**, not host data: the image ships only
  the entrypoint, so without it there is no driver to run. It is mounted
  **read-only** (Issue #514) — there is no reason the Vibe Coder should ever
  modify the running code. The checkout is updated on the _host_ before launch
  (Issue #512) and the in-container `git reset` that once forced this mount
  read/write is gone (Issue #513), so any write to `/workspace` from inside is a
  bug: it now fails loudly with `EROFS` rather than quietly changing the code
  the next cycle runs. The driver's PID file moved to the log directory for the
  same reason (see the inventory below).
- **The workspace is a named volume, not a host directory**. The work dir — repo
  clones, build churn, agent transcripts, session stores — and its
  content-approval sibling live on runtime-managed volumes (`vibe-work`,
  `vibe-approval-state`, `vibe-agent-state`): guest-owned filesystems at native
  speed where the virtiofs host mount was 50–75× slower on the metadata churn
  git and the build tools are made of. The volumes are keyed by fixed names, so
  their content survives every container **and** every image upgrade — a
  toolchain bump never re-clones a repository — while the host keeps no
  browsable copy of the worker's repositories at all: less cross-contamination
  between machine and container, and one less thing an operator can accidentally
  touch mid-run. A fresh volume is root-owned, so the launcher runs a short init
  (root, `--entrypoint chown`) that hands the mount roots to the image's
  unprivileged worker account; it is idempotent and re-run on every launch.
- **The configuration is a staged read-only copy.** The launcher copies
  `.config.json` into `~/.vibe-coder/run-config` on the host and mounts that
  directory read-only; `CONFIG_PATH` points every command inside the container
  at the copy, so a run consumes the configuration as launched and nothing the
  worker does inside the container changes it. It is a directory rather than a
  single-file mount because Apple container cannot mount a file — a file mount
  silently empties the container's other volumes.
- **Credentials are exposed per sub-directory, never wholesale.** Only the
  worker's `gh` material and each _enabled_ coding-agent provider's are mounted;
  anything else sitting in `~/.vibe-coder/credentials` stays on the host —
  including a registered provider that this run has not enabled, so no vendor's
  subprocess can read another vendor's secret. The sub-directory names come from
  the provider descriptors, so the enabled set decides which directories are
  mounted without touching the mount construction.
- **The launch plan stages each provider's own token (Issue #5973).** The host
  launch-plan command selects one token from the Claude token pool with the
  same selector and budget probe the worker used in the container, run on the
  host at launch (probing the pool first, then primed with the pool labels runs
  reported spent, file stems only, at most 16, each with its reset capped at
  seven days from when the host accepted it, however often it is read; a spent
  label the host measured is ranked on its measured budget, and the run's claim
  is used only for a label the host could not measure). For every enabled
  provider it provisions recognised entries from the selected token file.
  Without an API credential it also provisions that provider's supported
  subscription seed: Codex `auth.json` (one ChatGPT account) or Gemini
  `oauth_creds.json` (one Google account). The seed is projected onto recognised
  login fields; alternate account collections and unrelated fields stay on the
  host. A seed is not staged alongside an API credential. Other files,
  including JSON backups, bare keys, notes and nested directories, stay on the
  host. The launch inputs are written to
  `~/.vibe-coder/run-credentials/<container-name>/<subdir>/` (directories
  `0700`, files `0600`). The host mounts that copy read-only at the provider's
  credential target, instead of the whole sub-directory. Unselected pool files
  are not mounted. The host reads each of these inputs within 64 KiB
  (`MAX_CREDENTIAL_INPUT_BYTES`): a token file over the cap refuses the launch
  and removes its staged copy; an invalid or oversized subscription seed also
  refuses the launch. Unrecognised files are not read for copying and are
  logged by name. An over-cap `pool-state.json` or spent record is treated
  as absent. A launch whose selection or staging fails is refused (the
  plan exits non-zero, the launcher loop retries and the work stays in the named
  volumes). Each launcher removes its own container's staged copy on exit; a
  `SIGKILL`ed launcher leaves it behind, like its plan file. Rotation across the
  pool now happens per launch: the container holds one token plus a non-secret
  `pool-state.json` (labels and launch-time budgets), so a spent token ends the
  run as a quota pause while another pool token has budget, ahead of any
  provider fallback, and the host restart backoff restarts sooner, after which
  the next launch selects again. The trusted worker container still holds the
  enabled providers for orchestration. Agent children get a separate boundary:
  see **Per-invocation provider boundary** below. Plans without staged sources
  fail closed. The production command canonicalises bind sources, including
  read-only sources, and refuses enclosing mounts and alternate targets that
  could re-expose the host pool or another launch's stage.

- **The container-side `/home/vibe/.vibe-coder` is a local 0700 directory
  (Issue #5879).** That is the path inside the container, not the host's
  `~/.vibe-coder`. In a fleet container with virtiofs credential mounts, the
  `agent` account read `credentials/gh/hosts.yml` and listed the 0700 mounts
  beneath the root-owned 0755 parent. The image now makes it worker-owned at
  0700, so the kernel stops `agent` there. The entrypoint warns
  `[SECURITY] [CREDENTIAL_ROOT_SHARED]` when group or other execute is set on
  it, and `[SECURITY] [CREDENTIAL_ROOT_UNCHECKED]` when its mode cannot be
  read. The Container Build job's containment test starts the launch plan's
  container from the built image and checks that the worker reads a mounted
  synthetic credential and `agent` is refused; a fleet host's rebuilt image has
  not been checked.
- **Custom prompt directories are mounted only when configured, and only
  read-only** (Issue #850). `custom_label_prompts` names prompt templates that
  live on the host, and the container sees the workspace rather than the host —
  so without a mount every custom label fails at dispatch. The addition is the
  narrowest one consistent with this page: derived **only** from paths the
  operator explicitly named in `.config.json`, one mount per distinct containing
  directory, **read-only** (nothing inside the container has any business
  editing the operator's templates), and each source still routed through the
  same allowlist as every other mount — a prompt in the host home directory
  fails the launch rather than mounting it. The containing directory is mounted
  rather than the file because Apple `container` cannot bind a single file, so
  keep the prompts in a directory of their own. With nothing configured there is
  no mount and no variable, and the plan is exactly what it was. This is not a
  general-purpose host-path mount and must not become one.
- **The in-container paths are the ones the worker resolves for itself** from
  `HOME`, so no environment plumbing points it at them. The one exception is the
  custom prompt map: the staged `.config.json` still names the operator's _host_
  paths, so one file works in both modes, and `VIBE_CUSTOM_PROMPT_PATHS` carries
  the host → in-container translation the config loader applies.

Building a plan **fails loud** rather than emitting a broadened one when a mount
source is the host home directory or an ancestor of it, a container-runtime
control socket, a relative path, or a path carrying characters the launcher's
NUL framing could not pass. The finished argument list is then re-checked for
`--privileged`, `--cap-add`, `--device`, published ports and host namespaces
before it is returned — and, on a runtime that supports it, for the _presence_
of `--read-only` and its scratch `tmpfs` mounts (see below), so the immutable
root filesystem cannot be dropped by a later edit either.

### Shared clone roots and git metadata (Issue #4737)

- Clone roots on `vibe-work` are group-writable, setgid and **sticky**
  (`g+rwxs,+t`). The `agent` account, which runs repository code, cannot rename
  or unlink entries it does not own, so it cannot replace a clone's `.git` or a
  top-level tracked file.
- Git metadata under a clone's `.git` (and a linked worktree's `.git` file) is
  stripped of group and other write at every launch, so `agent` cannot write
  into it either.
- The strip cannot reach files `agent` already owns. The entrypoint therefore
  checks the ownership of `.git` and its first two levels (including `config`
  and `hooks`) in worker-owned clone roots. A clone with any file not owned by
  the worker is warned about and moved into a private, randomly named
  `.untrusted-<name>-*` directory. If the move fails, access to the clone is
  disabled and a warning is emitted. Before reusing a clone, the worker checks
  ownership of its root and `.git` and refuses foreign-owned paths. Tier-2 data
  siblings created and owned by `agent` are left in place.
- `safe.directory '*'` is kept deliberately: the worker's git needs that trust
  for the mounted clones. These protections prevent `agent` replacing or
  writing git metadata in worker-owned clones; tier-2 sibling trust is tracked
  separately in Issue #4756.
- The cost: tooling run as `agent` can no longer rename over a vibe-owned
  top-level file, such as a lockfile. Builds write elsewhere: on a runtime that
  refuses trim, cargo's `target/` goes to the ephemeral layer
  ([`ephemeral_build_cache.ts`](../worker/deno/lib/ephemeral_build_cache.ts)),
  and tool caches sit under `VIBE_STATE_DIR`.
- Residual: the entrypoint is the only place these modes are set, so a clone
  created after launch is covered only from the next launch.

## What is deliberately not exposed

None of the following is mounted, and none of it exists inside the container:

| Host resource                                                                                  | Why it stays outside                                                                                  |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| the host home directory (wholesale)                                                            | The mount set is explicit; a wholesale home mount is refused by the plan builder                      |
| `~/Documents`, `~/Desktop`, `~/Pictures`                                                       | Operator data the worker has no business reading                                                      |
| `~/.ssh` and normal SSH material                                                               | The worker authenticates from its own credential directory, never the operator's keys                 |
| the macOS `~/Library`, Keychain material included                                              | No runtime step may reach a host credential store                                                     |
| `/var/run/docker.sock`, `/run/docker.sock`                                                     | The Docker control socket is host-level root                                                          |
| `/run/podman/podman.sock`, `/var/run/podman/podman.sock`, `/run/user/<uid>/podman/podman.sock` | The Podman control sockets, rootless included                                                         |
| `/var/run/container.sock`, `/run/container.sock`                                               | The Apple `container` control socket                                                                  |
| the host filesystem above the mounts                                                           | Only the mounts above are bound in                                                                    |
| `~/auto-issue-work` on the host                                                                | Obsolete since — the workspace lives on the `vibe-work` volume; a leftover host copy is never mounted |

`worker/deno/tests/container_containment_test.ts` proves this by starting a real
container from a real launch plan against a synthetic host fixture and asking
the container itself what it can reach — each path, socket and a canary file
planted outside every mount is probed under its own identifier, so a failure
names exactly what became reachable. A control socket must not merely be
unreadable: it must not exist inside the container at all. CI sets
`VIBE_CONTAINMENT_REQUIRED=1` so the suite cannot end up silently skipped.

## Per-invocation provider boundary (Issue #5973)

`runClaudeWithTimeout` and the fleet review round's Claude, Codex and DeepSeek
spawns (`review_round.ts`) prepare private material for each container
invocation, independently of GitHub App provisioning. `prepareProviderInvocation` reuses the
subscription projection from `provider_credential_stage.ts` and the namespace
wrapper from `agent_credential_mask.ts`. The child gets its selected provider's
filtered environment and a fresh CLI home. A subscription home receives only
its selected Codex or Gemini login projection; no API key is added as fallback.
The worker keeps selection, pool rotation and provider fallback. A retry or
provider change passes through preparation and verification again. Concurrent
Quorum calls have different invocation directories and cleanup owners.

Provider-home masks include canonical login-file targets, so an unselected
login symlink cannot expose a credential outside its home. Dangling aliases
and login files with multiple hardlinks refuse preparation. When
`GEMINI_CLI_HOME` is `HOME`, the Gemini state mask covers `.gemini`, preserving
access to checkouts elsewhere under `HOME`.

The nested user/mount namespace hides the configured credential root, default
and configured provider homes, and the agent-state volume except for the
invocation's own directory. The agent runs in an inner user namespace which
cannot unmount the outer masks. It shares the worker's `/proc`, but the kernel
refuses it the environment, root, working directory and open files of any
process outside its own user namespace, so `/proc/<pid>` leads to neither the
worker nor another invocation. The probe checks that refusal against the
worker's own PID before every launch. Process names and arguments stay visible,
and credentials are never passed as arguments. A private `/proc` is not used:
runtimes that mask parts of `/proc` make the kernel refuse a nested mount of it.
Every step `exec`s, so the runner's process-tree kill and tag reaper see the same
PIDs as before. This does not create a new network namespace: the container's
existing proxy and egress restrictions remain in force.

A setuid program cannot change account inside the namespace, so a
`sudo -u agent` command the coding agent types itself fails there. The agent runs
such a command directly instead. The worker's own drop to the `agent` account for
quality gates happens outside the namespace and is unchanged.

Preparation or namespace-probe failure returns
`[PROVIDER_ISOLATION_UNAVAILABLE]` with a redacted cause, before the provider
starts. The worker classifies this as an infrastructure refusal for bounded
rechecking, preserving work rather than charging the coding failure ladder.
There is no unrestricted-process fallback or option to expose the full pool.
Work, approval and agent-state volumes must have distinct names so a second
mount cannot alias the masked state volume.

Session indexes live under `auto-issue-work-agent-state/sessions-v1/`, keyed by
provider, checkout, selected account authority and session ID. A restart copies
only that session's supported data into another invocation directory, using
`session_manager.ts`'s allowlist (Gemini chat data under `.gemini/tmp`). Legacy
shared histories stay on disk but are not imported wholesale. Before a known
session starts, its index points at its durable active directory so an
interruption retains its transcript. On normal exit/cancellation, the worker
persists a projected refresh under a lock and compare-before-write, so an older
concurrent copy cannot overwrite a newer refresh. Codex account-ID changes are
refused. A run that is killed never reaches that step, so a worker-only record
in `logins-v1/` names the durable login each private copy came from. Every new
invocation on that login, and the start-up sweep, writes a leftover refresh back
under the same rules first, whether or not a session index names the run. A
refresh that could not be written keeps its directory for the next attempt. Supported rollouts are copied back for trusted budget readers.
Saved snapshots copy allowlisted session data, omitting the root `auth.json`,
`.gemini/oauth_creds.json` and settings files. Temporary invocation material is
removed by its owner, including on failed launch. Resuming a session replaces
its snapshot. SIGKILL can leave active material behind, hidden from other
invocation namespaces; at the next container start, before any agent runs,
housekeeping removes every invocation or snapshot directory no session index
names, and indexes unused for seven days with their snapshots. Cleanup faults emit `[PROVIDER_ISOLATION_CLEANUP_FAILED]`; they do
not enable a broader launch. This is session persistence, not a credential broker.

A fleet babysitter repair container has no work volume and no `WORK_DIR`, so
`babysitter-repair` gives its agent a state root in a new owner-only temporary
directory and removes it when the agent ends. A killed repair's state goes with
its container (Issue #6085).

A review round keeps its fallback chain: a refused boundary ends the round, and
only a usage limit or a missing Codex CLI moves it on. Its Codex attempt gets a
projection of the login in the round's own Codex home, with the private state in
`codex-agent-state` beside it on the log directory, so a refresh outlives a
killed round's container. Rounds run side by side, so only state older than a
day is removed there. Other attempts keep their state on the container's own
`/tmp`. Worker agents also have both review directories hidden, because every
container mounts the log directory.

```mermaid
flowchart LR
    H[Trusted host pool] --> W[Staged worker credentials]
    W --> S[Trusted provider and account selection]
    S --> P[Private invocation material and CLI state]
    P --> V{Namespace verified}
    V -->|yes| A[Agent with selected access]
    V -->|no| R[Refuse and retain work]
```

**Evidence and limits.** Synthetic filesystem, launch-plan and refusal tests
are in `worker/deno/tests/provider_invocation_5973_test.ts`,
`worker/deno/tests/provider_launch_mounts_5973_test.ts` and
`worker/deno/tests/credential_isolation_5849_test.ts`; unattended refusal/retry
coverage extends the existing #5972 harness. Launch plans cover Docker, Podman
and Apple container; they do not prove kernel enforcement. The real namespace
step reports **NOT CHECKED** when the runtime refuses namespaces. It passed once
by hand on apple-container 1.2.2 (image `vibe-coder:9add756c021f`, Linux 6.18,
Debian 13) with synthetic credentials.

**Docker and Podman were not measured.** Docker's default seccomp profile is
documented to refuse `unshare` to a container with no capabilities, and this
worker drops them all. Where the runtime refuses it, every agent launch on that
host is refused until user namespaces are allowed there: the launch plan does not
widen the profile.

For operational verification inside each approved runtime image, use synthetic
fixtures, from `worker/deno`:

```sh
deno task test tests/provider_invocation_5973_test.ts --filter 'private namespaces hide' < /dev/null
```

Record a passed real-namespace step separately from an ignored step, and record
the runtime/image revision. Keep the existing container and egress restrictions;
a refused probe is not permission to widen them. The selected credential is
still readable by its own agent and usable through allowed destinations, so
R9 remains open. Native host runs are outside this container-only boundary.

## The agent's GitHub credential

The coding agent's `gh` and `git` do not rely only on the staged `hosts.yml`.
On a run with a claimed issue and a configured GitHub App (`GITHUB_APP_ID`,
`GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_PRIVATE_KEY_PATH` all set), they use
per-run installation tokens that the trusted worker mints for that run: a write
token for the claimed issue's repository and a read token for the whole
installation. In this section, "a run with a claimed issue" and "the claimed
issue's repository" also cover a run with no claimed issue whose write allowlist
the worker seeded with exactly one repository (an idle-task scan), with that
repository as the target. This section records where the tokens live and what
bounds them.
The enforcement is recorded in [THREAT-MODEL.md](THREAT-MODEL.md) (R11) and
[SECURITY.md](../SECURITY.md).

On a `github_app_required` host (Issue #6566) the worker deletes the staged
`hosts.yml`, every agent that needs GitHub gets a scoped pair or does not launch,
and the read token reaches only the target and its declared internal
dependencies. The agent's `git` also gets the worker's own
[fail-closed git settings](GITHUB-APP-IDENTITY.md#failing-closed), so no stored
helper, HTTP header or SSH key can answer for GitHub. See
[GitHub App Identity](GITHUB-APP-IDENTITY.md#the-workers-own-identity). The
App private key is still a file; only the mask below hides it. The bullets that
follow describe an unmanaged host where they differ. The `review-round` and
`babysitter-repair` containers instead run on the one App token their launcher
hands them; see [Failing closed](GITHUB-APP-IDENTITY.md#failing-closed).

- **Where they live.** On a run with a claimed issue and a configured GitHub
  App, two 0600 files in a 0700 per-run directory: `gh-token` (the write
  token), named by `VIBE_AGENT_GH_TOKEN_FILE` and also exported as `GH_TOKEN`,
  and `gh-read-token` (the read token), read only by the credential helper.
  The `gh` guard shim reads the write file on every call, so a stale
  `GH_TOKEN` from the original environment cannot shadow a refreshed token. On such a run `GH_CONFIG_DIR` names an empty
  `gh-config` directory (mode 0700) inside that per-run directory, so with
  `GH_TOKEN` unset the real `gh` and the shim find no stored credential:
  `gh auth token` and `gh auth git-credential` exit non-zero instead of returning
  the staged installation-wide credential (Issue #5879).
- **What the write token can reach.** The claimed issue's repository only, with
  permissions capped at the role ceiling and intersected with what the
  installation holds. The ceiling follows the run's role: a question, planning
  or grill-me run, a clarification run (the clarity assessment, whose output the
  worker parses), a security_scan run (read-only prompt, Write and Edit
  disabled), a summarise run (text-in/text-out, Bash, Write and Edit disabled),
  a health run (the health and Fable probes, whose only prompt is "Respond with
  exactly: OK"), a duplicated_knowledge run (read-only prompt that files issues,
  never a pull request) or an idle-task scan run (best_practices, dead_code,
  deprecated_api, doc_coverage, documentation_audit, format_drift, orphan_deps,
  private_repo_reference_audit, retro, test_audit, github_actions_audit or
  supply_chain_readiness: read-only prompts that file issues, never a pull
  request, with Write and Edit disabled) gets `issues: write`, read on contents,
  pull requests, metadata, actions, checks and statuses, and no `workflows` (no
  push, no workflow edits, no pull request), and every other run gets the
  issue-role ceiling with `workflows: write`. It is what `gh` uses, so an
  issue/PR operation or a git push outside that repository is refused by GitHub
  itself with 403 — the token does not reach anywhere else.
- **What the read token can reach.** Every repository in the installation (on
  an unmanaged host),
  with `contents: read`, `metadata: read` and `issues: read` only — no write
  permission on any repository, and never narrowed to a repository list. Git
  reaches it through the container's
  `gh auth git-credential` helper (staged with
  `credential.https://github.com.useHttpPath true`), which resolves to the
  shim: the wrapper answers the write token for exactly the claimed issue's
  repository (matched case-insensitively, as GitHub matches repository names)
  and the read token for every other path, re-reading the files on every call.
  An issue that needs its family of repositories cloned can therefore read them
  all without holding write anywhere.
- **Refresh and revocation.** On a run with a claimed issue and a configured
  GitHub App, the pair is refreshed 15 minutes before expiry while the agent
  runs, with bounded retries at 30 s, 60 s and 120 s. Each later pair (a
  refresh or the replacement minted after a revoked token) is verified the
  same way as the first — the write token against the same single repository
  and the first write token's granted permissions, the read token against the
  read-only ceiling with no repository list — so it is identical or narrower
  and never wider; a wider one is revoked and never written. While the agent
  runs, the worker also checks the held tokens with a read-only
  `GET /installation/repositories`, 5 minutes after each pair is issued and
  after each check (deferred another 5 minutes while a refresh is in
  progress). A 401 logs `[SECURITY] [AGENT_GH_TOKEN_REVOKED]` and mints a
  replacement through the same bounded retries and verification; if those
  fail, the revoked token's files are removed at once, and another bounded
  series starts 5 minutes after each failed one, until the run stops; a pair
  that verifies rewrites the files. Any other answer, or a
  check that fails, logs `[SECURITY] [AGENT_GH_TOKEN_CHECK_FAILED]` with the
  cause, keeps the pair in use and checks again at the next interval. When the
  agent exits, every token issued for the run is revoked and the directory is
  removed. Concurrent runs hold separate tokens.
- **Fail closed.** On a run with a claimed issue and a configured GitHub App,
  if the first pair cannot be minted or does not verify, the agent is not
  launched (`[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]`). After the bounded
  retries fail, the worker logs `[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED]`
  and removes the token files when the current pair expires (at once for a
  revoked token); there is no ambient or broader fallback. It then starts
  another bounded series 5 minutes after each failed one, until the run stops,
  and a pair that verifies rewrites the token files, so the agent's next call uses it without
  a restart. Each failed series logs the warning again. On such a run, a
  missing or empty file makes the shim refuse with
  `[SECURITY] [AGENT_GH_TOKEN_UNAVAILABLE]` — the credential helper included,
  which refuses rather than answering with another credential.
- **Default-branch check.** On a run with a claimed issue and a configured
  GitHub App whose write token GitHub granted `contents: write`, the worker
  reads the target repository's default-branch rules with the run's read token
  immediately before launch (`GET /repos/{repo}`, then
  `GET /repos/{repo}/rules/branches/{branch}`). With no `pull_request` rule it
  logs `[SECURITY] [AGENT_DEFAULT_BRANCH_UNPROTECTED]` naming the repository,
  the branch and `repo-settings-harden --apply`; when the rules cannot be read
  (a failed request such as a network error, an error status, a malformed
  response, or 100 or more rules with no `pull_request` rule among them) it
  logs `[SECURITY] [AGENT_DEFAULT_BRANCH_UNCHECKED]` with a redacted cause.
  Either way the agent still launches, so the write token can push to an
  unprotected default branch directly. The rules endpoint reports rulesets only,
  so a branch protected only by classic branch protection reads as unprotected,
  and bypass actors are not checked. See R11 in [THREAT-MODEL.md](THREAT-MODEL.md).
- **Linux mask for App-mode runs (Issue #5879).** On a claimed-issue run with a
  configured GitHub App on Linux, the worker probes a nested user and mount
  namespace, and the agent runs inside it with four paths masked: the GitHub
  App private key (bind-mounted over by `/dev/null`, so it reads empty), the
  worker's `GH_CONFIG_DIR` (the staged `hosts.yml`), the source it is staged
  from (`~/.vibe-coder/credentials/gh`) and `$HOME/.config/gh` (each directory
  covered by an empty mode-000 tmpfs). The mask is verified by
  a probe before each launch and applies only where that probe passes. The
  probe passes only when those paths are unreadable and `id -u` matches. A path
  that equals or contains the agent's checkout or per-run token directory is
  never masked. The mask's own tools (`id`, `unshare` and `mount`) are resolved
  on one fixed system `PATH` for both the probe and the launch, and the agent's
  own `PATH` is restored only for the agent command, so a passing probe checks
  the same mask tools the launch uses. Inside the mask, the App key and the
  `gh` config stay unreadable, including after `umount` is tried on each, as
  `worker/deno/tests/agent_credential_mask_5879_test.ts` checks (it asserts the
  secrets are absent, not the exact error text). The worker's
  `/proc/<pid>/root` and `environ` are denied:
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts` launches a stub
  agent through `runClaudeWithTimeout` and checks that it cannot read the App
  key through `/proc/<worker pid>/root`, the worker's `environ`, or any of the
  three copies of a synthetic `hosts.yml`, while the agent still runs as its real uid and
  the worker can still signal it. If the probe fails (user namespaces forbidden,
  for example by Docker's default seccomp profile or Ubuntu 24.04's AppArmor
  restriction; macOS has no `unshare`), the worker logs
  `[SECURITY] [AGENT_CREDENTIAL_MASK_UNAVAILABLE]` with the cause. In a container
  it then refuses the run and revokes its tokens: the provider boundary has
  already proved that namespaces work there, so a mask that fails is a fault and
  not a missing feature. Outside a container it launches the agent unmasked, as
  before: warn and continue, as `CREDENTIAL_ROOT_SHARED` does. The cause is the probe's first stderr line: it names the path still
  readable, the credential root that shows more than the run's own directory, or
  the run's own directory that is unreadable. A failure to start gives the
  shell's or `unshare`'s own error line; a wrong uid gives a `uid mismatch`
  note. Residual
  risks: the per-run tokens stay
  readable by the agent by design; each run's token directory sits inside a
  per-account private root (`vibe-agent-creds-uid<N>` in the system temp
  directory, created or hardened to 0700 and owner-checked; if it is not
  private, for example owned by another uid or group or other writable,
  provisioning fails closed with `[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]` and
  the agent does not launch). Where the probe passes, the namespace also covers
  that root with a tmpfs (mode 0711) in which only the run's own directory is
  bind-mounted back, so the agent cannot list or read other concurrent runs'
  token directories, including runs started after it; the probe also checks
  that only the own directory is visible there and that it stays readable.
  Where the probe fails outside a container, on macOS and on non-App runs, an
  agent at the same uid can read other runs' token directories by path, because file
  modes do not separate processes of the same uid. The independent container
  provider boundary above hides provider credentials (R9) or refuses launch;
  the optional GitHub mask alone does not. Non-App runs can still use the
  staged runtime PAT; GitHub authentication remains a separate control. The GitHub mask
  was measured only by the repository's tests run inside one development
  container guest (Apple container, Linux 6.18, aarch64). That is not a
  production container run, and the mask is not yet measured on Docker, Podman
  or a native Linux host. The optional GitHub mask requires an App; the
  container provider boundary is independent of it. A separate agent account
  remains the stronger control.
- **Residual exposure, stated plainly.** Where the mask above does not apply,
  the agent runs as the same uid as the worker inside the container, so a
  process that reads the filesystem directly
  can read the staged `hosts.yml`, which carries the installation's full
  reach, and the GitHub App private key; a process that sets `GH_CONFIG_DIR` back to the staged directory, or reads that file, still reaches the broad credential. On a run with a claimed issue and a
  configured GitHub App, a process that calls the real `gh` binary by absolute
  path with the stale environment token is not refreshed; it fails once that
  token expires rather than widening. On that run, a revoked token is found
  by the 5-minute check, or sooner when git or an allowed `gh` call through the
  shim reports it: git's credential `erase`, and a `gh` call the guard allows
  whose real `gh` then exits non-zero (gh exits 1 on a 401, as on other failures; the shim does not
  read its output), make the shim touch `gh-token-rejected` in the run's
  directory, and the worker checks for that marker every 15 seconds and probes
  at once when it is there. Only the probe's 401 mints replacements, through the
  bounded retries; any allowed `gh` call whose real `gh` then fails can prompt a probe, as
  can an agent that touches the marker itself, at a cost of up to two read-only
  probe calls every 15 seconds against the installation's rate limit. A call to
  the real `gh` binary by absolute path touches nothing and waits for the
  5-minute check. The agent's failed call is not retried, because re-running
  it could repeat a write. Live
  verification against disposable GitHub repositories has not been done; the
  evidence is fixture tests. One of them
  (`worker/deno/tests/agent_run_credential_transport_5879_test.ts`) runs one
  unrestarted agent through the real `git` over smart HTTP and an API call
  through the `gh` shim across two rotations, against a local server that
  refuses expired, revoked and out-of-scope tokens; the `gh` binary behind the
  shim is a stub that makes the call with the token the shim hands it.
  In another test in that file the issue-role write token, which carries
  `workflows: write`, pushes a workflow edit and opens a pull request on the
  agent's own repository, while a write token minted with a ceiling that
  omits `workflows` has the same workflow push refused and its plain push
  lands; the local server's pre-receive hook models GitHub's workflows rule,
  so this is a fixture result, not GitHub's behaviour. The containment harness
  (`worker/deno/tests/credential_isolation_5849_test.ts`) drives the per-run
  tokens through production provisioning with synthetic credentials. The
  environment handed to the agent holds the write token. It holds no value of
  the staged credential, the read token or the App signing key. On that run `GH_CONFIG_DIR` names the
  empty per-run `gh-config` directory, and the staged `hosts.yml` stays readable
  by path where the mask above does not apply. The harness starts no
  container, and the provisioning test was not run per runtime or provider. A
  second test in the same harness builds the production launch plan for every
  registered runtime (Docker, Podman, Apple container) and every registered
  provider: each plan still mounts the `gh` sub-directory and that provider's
  sub-directory read-only, and none mounts a GitHub App key kept at the
  credential directory's root or passes a `GITHUB_APP_*` `--env`. That is the
  launch plan only; no container was started on any runtime. R11 stays open,
  and R9 (provider credentials) is only narrowed (the unselected pool files and a second
  credential under another name are no longer mounted, Issue #5973; the
  selected access remains readable to its own agent; the independent invocation
  boundary above hides other providers and shared CLI state or refuses launch)
  and stays open.

## The container root filesystem is read-only

The container is an execution environment, not the durable worker state:

- **`--read-only`** — the root filesystem is **immutable** (Issue #516). A
  compromise inside the container cannot plant a binary on `PATH`, edit the
  image's own scripts, or leave anything at all behind outside the writable
  exceptions below.
- `--rm` removes the container on exit, so nothing accumulates between runs.
- `--cap-drop ALL` and `--security-opt no-new-privileges` are passed wherever
  the runtime understands them. Apple `container` takes neither, because each
  container is already its own lightweight VM.
- The image is rebuilt only when its content-derived reference is absent
  locally, so a changed container definition is simply a different image.

### The writable exceptions

Everything else fails with `EROFS` — loudly, in the worker log, rather than
corrupting state:

| Writable path                                               | What it is                                                                                                                                                   | Options                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `/tmp`                                                      | scratch `tmpfs` — the entrypoint's `VIBE_SCRATCH_DIR`, `TMPDIR`, and the browser profile at `/tmp/vibe-playwright-profile-<user>` (per-account, Issue #1242) | `rw,nosuid,nodev,exec,mode=1777`                                 |
| `/var/tmp`                                                  | scratch `tmpfs` — POSIX's other world-writable scratch directory, which tools reach for without asking                                                       | `rw,nosuid,nodev,noexec,mode=1777`                               |
| `/run/vibe-secrets`                                         | the credentials `tmpfs`, away from the agents' scratch (Issue #570)                                                                                          | `rw,nosuid,nodev,noexec,mode=0700` + the container user as owner |
| `/home/vibe/auto-issue-work` (+ its approval-state sibling) | the named volumes: clones, caches, agent state                                                                                                               | read/write mounts                                                |
| `/home/vibe/logs`                                           | the log mount                                                                                                                                                | read/write mount                                                 |

`exec` only where it is genuinely needed: the agent runs scratch scripts it
writes under `/tmp`, and `/var/tmp` is pure data. `/run` is deliberately **not**
given a `tmpfs` — the image ships it root-owned `0755` and the worker runs as an
unprivileged account, so it was never writable from inside the container and a
`tmpfs` would only hand a root this container does not have somewhere to write.

`--read-only` and those `tmpfs` mounts are **one decision, not two**: a
read-only root with no writable scratch is a container that cannot run, so
`worker/deno/lib/container_launch.ts` makes `tmpfs` support a precondition of
read-only support — a runtime dialect claiming one without the other is refused
loudly — and a runtime that takes no `tmpfs` gets **neither**. Apple `container`
is that runtime (`supportsTmpfs: false`, `supportsReadOnly:
false`): each
container there is its own lightweight VM, which is the compensating control,
and the entrypoint puts its scratch root on the `vibe-work` volume instead. The
finished argument list is re-checked both ways — the flag must be present for a
supporting runtime, and it can never appear without its scratch — so no future
edit can quietly drop half the pair.

**Ownership of the credentials `tmpfs` is spelled per runtime** (Issue #727). A
`mode=0700` `tmpfs` that lands root-owned is unusable by the unprivileged
account the container runs as, so the mount must also name its owner — and the
runtimes disagree about how:

| Runtime           | `--tmpfs /run/vibe-secrets` value                                                                                                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker            | `rw,nosuid,nodev,noexec,mode=0700,uid=<uid>,gid=<gid>` — the kernel's own `tmpfs` options, passed straight through                                                                                 |
| Podman            | `rw,nosuid,nodev,noexec,mode=0700,U` — Podman refuses `uid=`/`gid=` (`unknown mount option "uid=1000"`, which killed the whole launch) and rewrites its own `U` into the exec user's `uid=`/`gid=` |
| Apple `container` | no `tmpfs` at all; the entrypoint's own `0700` sub-directory under the durable state root is the protection                                                                                        |

The `mode=0700` and `noexec` half is **not** dropped to work around Podman's
refusal: that would hand back the world-readable credential directory that
Issue #564 closed. The dialect therefore records the two capabilities
separately — `tmpfsHonoursOptions` (does the runtime parse `path:options` at
all?) and `tmpfsOwnership` (how does it say "this mount belongs to the
container user"?).

Durable state lives **only** in the mounted workspace, logs, configuration and
credentials. Anything the worker writes elsewhere is gone at the next launch —
which is what makes restarting the container a genuine repair.

## The writable-path rule

> **Nothing writes to the image layer.** Every in-container write lands on
> `/tmp`, on a mounted volume, or on one of the two roots the entrypoint
> resolves below — never under `${HOME}` itself and never anywhere else on the
> root filesystem.

The rule exists so the root filesystem can be mounted read-only (`--read-only`,
now the default wherever the runtime supports it — see above) without breaking a
run. `${HOME}` is `/home/vibe`, an **image layer**: it is not writable at all
once that flag is set, so a writer left there is a launch failure, not a
theoretical one. `container/entrypoint.sh` resolves two roots before its first
write and exports them:

| Root               | Env                | Where                                                                                                 | For                                   |
| ------------------ | ------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------- |
| per-launch scratch | `VIBE_SCRATCH_DIR` | `${TMPDIR:-/tmp}/vibe-scratch`, else `…/auto-issue-work/.container-scratch` on the `vibe-work` volume | anything rebuilt on every start       |
| durable state      | `VIBE_STATE_DIR`   | `…/auto-issue-work/.container-state` on the `vibe-work` volume, else `${VIBE_SCRATCH_DIR}/state`      | caches worth keeping between launches |

A tmpfs alone is not an answer: Apple `container` reports `supportsTmpfs: false`
([`container_runtime.ts`](../worker/deno/lib/container_runtime.ts)), so on that
runtime `/tmp` is ordinary root filesystem. Every scratch writer therefore has a
volume fallback that works on a runtime taking no tmpfs at all. The scratch root
is cleared on every start, so the volume fallback never accumulates. Both roots
are on the work-volume housekeeping's reserved list, so the scratch-pruner
cannot age a live launch's state out from under it.

```mermaid
flowchart TD
    W["✍️ a writer"] --> Q{"survives the launch?"}
    Q -->|no| S["VIBE_SCRATCH_DIR<br/>/tmp → vibe-work volume"]
    Q -->|yes| D["VIBE_STATE_DIR<br/>vibe-work volume"]
    Q -->|it is worker output| M["a mount:<br/>workspace · logs"]
    X["🚫 \${HOME}, the image layer"]
    W -.never.-x X
    style X fill:#d00000,stroke:#9d0208,color:#fff
    style S fill:#e85d04,stroke:#dc2f02,color:#000
    style D fill:#2d6a4f,stroke:#1b4332,color:#fff
    style M fill:#40916c,stroke:#2d6a4f,color:#fff
```

### The inventory

Every path written inside the container, and the class it was assigned:

| Writer                                                                                         | Was                                                                                                                 | Now                                                                                    | Class                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the staged worker source (Issue #4302)                                                         | `${HOME}/.worker-src`                                                                                               | `${VIBE_SCRATCH_DIR}/worker-src`                                                       | scratch — `rm -rf`'d and re-copied every start                                                                                                                                                                                         |
| git's global config (`safe.directory`, the HTTPS rewrite, the credential helper, the identity) | `${HOME}/.gitconfig`                                                                                                | `${VIBE_STATE_DIR}/gitconfig` via `GIT_CONFIG_GLOBAL`                                  | durable state — recomputed from the mounted credential every start, and rebuilt from it mid-run if it is lost (Issue #564); a clone git refuses as dubious ownership restores the `safe.directory` line and retries once (Issue #2825). Both repairs run only inside the image: a host run never writes the operator's own `~/.gitconfig` |
| the writable `gh` config copy (Issue #4220)                                                    | `${HOME}/.config/gh-runtime`                                                                                        | `${VIBE_SECRETS_DIR}/gh` via `GH_CONFIG_DIR`, falling back to `${VIBE_STATE_DIR}/gh`   | durable state — re-copied from the read-only mount every start, and re-staged from it mid-run if it goes missing (Issue #564)                                                                                                          |
| temporary files (`mktemp`, `Deno.makeTempDir`)                                                 | `/tmp`                                                                                                              | `/tmp`, or `${VIBE_SCRATCH_DIR}/tmp` via `TMPDIR` when `/tmp` is refused               | scratch                                                                                                                                                                                                                                |
| the browser profile                                                                            | `/tmp/vibe-playwright-profile-<user>`                                                                               | unchanged                                                                              | scratch                                                                                                                                                                                                                                |
| the Deno cache (Issue #4302)                                                                   | `…/auto-issue-work/.deno-cache`, falling back to the image's `DENO_DIR`                                             | unchanged, falling back to `${VIBE_SCRATCH_DIR}/deno-cache`                            | persistent — on the volume                                                                                                                                                                                                             |
| `XDG_CONFIG_HOME`                                                                              | `${HOME}/.config`                                                                                                   | `${VIBE_SCRATCH_DIR}/config`                                                           | scratch                                                                                                                                                                                                                                |
| `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`                                            | `${HOME}/.cache`, `${HOME}/.local/…`                                                                                | `${VIBE_STATE_DIR}/{cache,data,state}`                                                 | persistent                                                                                                                                                                                                                             |
| cargo's registry cache                                                                         | `${HOME}/.cargo`                                                                                                    | `${VIBE_STATE_DIR}/cargo` via `CARGO_HOME`                                             | persistent                                                                                                                                                                                                                             |
| npm's cache                                                                                    | `${HOME}/.npm`                                                                                                      | `${VIBE_STATE_DIR}/npm` via `npm_config_cache`                                         | persistent                                                                                                                                                                                                                             |
| the agent's session transcripts (Issue #4170)                                                  | —                                                                                                                   | `…/auto-issue-work/.claude-config` via `CLAUDE_CONFIG_DIR`                             | persistent — already on the volume                                                                                                                                                                                                     |
| the crash-notification rate limit                                                              | `${HOME}/.vibe-coder` — the root-owned parent of the credential mounts, so already refused                          | `…/auto-issue-work/.crash-state`                                                       | persistent — it must outlive the restart it throttles                                                                                                                                                                                  |
| repository clones, build artefacts, worker state                                               | `…/auto-issue-work`                                                                                                 | unchanged                                                                              | persistent — the `vibe-work` volume                                                                                                                                                                                                    |
| cargo's build artefacts on a trim-refused runtime (Issue #2247)                                | `<checkout>/target` — on the volume, where the blocks never come back                                               | `/var/tmp/vibe-cargo-target/<checkout key>` via `CARGO_TARGET_DIR`                     | ephemeral — the container's own layer, released at every relaunch; the pre-PR verifier's disposable checkout is released when the verifier finishes (Issue #4743); an `agent`-built dir is released as `agent` (Issue #5105)                                                                      |
| worker logs                                                                                    | `${HOME}/logs`                                                                                                      | unchanged                                                                              | persistent — the log mount                                                                                                                                                                                                             |
| the driver's PID file (Issue #514)                                                             | `/workspace/.run.pid` — the checkout, now read-only                                                                 | `${HOME}/logs/.run.pid`                                                                | persistent — the log mount, so the guard still bounds one driver per host                                                                                                                                                              |
| the startup orphaned-branch sweep (Issue #514)                                                 | `git fetch --prune` and `git branch -d` in the process working directory, which the entrypoint sets to the checkout | not relocated — the sweep probes the git directory first and skips with a named reason | host-side work: the host updates the checkout before each launch (Issue #512)                                                                                                                                                          |

**Each relocation degrades loudly.** When a target cannot be created or written,
the entrypoint names the path it refused and the fallback it took, in the same
shape as the existing durable-Deno-cache warning; when no candidate at all is
writable it says the legacy `${HOME}` paths are being kept and that they need a
writable root filesystem. Nothing is swallowed, so a read-only root produces a
named warning rather than a mystery.

**Adding a writer?** Decide its class first — rebuilt every launch, or worth
keeping — then write it under `${VIBE_SCRATCH_DIR}` or `${VIBE_STATE_DIR}` and
add a row above. A path under `${HOME}` that is not one of the mounts is a bug,
and `worker/deno/tests/container_entrypoint_test.ts` asserts the entrypoint
leaves `${HOME}` untouched.

## The network boundary

On Docker and Podman the worker container is attached only to an internal
network. Its outbound traffic goes to the [egress proxy](#egress-proxy) on that
network. The proxy is also connected to the runtime's outbound bridge and dials
only hosts on the [egress allowlist](#egress-allowlist), port 443. There is no
fallback onto an open network when the internal network or the proxy fails to
start.

- **Outbound** from the worker goes through the proxy, then the allowlist.
- **No inbound ports.** The launch plan publishes nothing, and the containment
  suite asks the runtime (`inspect`) for the running container rather than
  inferring it from the launcher's arguments. The proxy publishes nothing
  either.
- **Never host networking.** `--network host` (and any host namespace) is
  rejected by the plan builder before the arguments are returned.
- **Apple container has measured partial containment** (#4051): the worker
  normally joins an internal network and the same allowlist proxy joins both
  that network and `default`. Host/LAN access remains a known gap. The startup
  report never describes this as complete default-deny enforcement.

## Apple measured containment

Apple users do not need Docker or Podman (#4051). The launcher measures the
installed CLI and macOS versions, verifies the network flags against actual
help, and uses the dialect verified on Apple CLI 1.2.2 and macOS 26 or later:
`network create --internal`, repeated `run --network`, and `network delete`.
Custom-network bare-name DNS is unavailable, so the worker receives the proxy's
inspected internal IPv4 address. No proxy port is published.

In internal mode the worker also gets `run --dns 127.0.0.1`. The internal
network's resolver does not answer, and Deno's `fetch` resolves the target
before it uses `HTTPS_PROXY`, so each new host waited about 10 seconds for that
lookup to time out. A loopback resolver is refused at once and the request goes
straight to the proxy, which resolves and checks the host. This only changes the
worker's default resolver: a process that asks the internal network's gateway
resolver by address still reaches it, so the flag is not a DNS control and hides
nothing from the self-check below.

`VIBE_APPLE_EGRESS_MODE=auto` is the default. It selects `internal` when the
measured CLI/macOS support that dialect, otherwise deliberately selects
`advisory` and records the missing capability. `internal` explicitly refuses an
unsupported host; `advisory` explicitly retains proxy filtering and routing
without promising direct-egress restrictions. A failed setup never changes its
selected mode or launches the worker on an unrestricted fallback.

Before claims, the **actual worker** runs the shared CONNECT allow/deny checks
and direct IPv4, IPv6, hostname, DNS and controlled host-listener probes. In
internal mode its DNS and hostname probes ask the internal network's gateway
resolver directly: the supervisor passes the gateway address it inspected as
`VIBE_EGRESS_DNS_SERVER`, and the hostname probe dials the address that resolver
returned. So `dns` and `directHostname` measure what any process in the worker
could reach, not the loopback stub. A separate disposable default-network
container runs the same direct probes as a negative control, with no agent,
mounts or credentials, using its own system resolver. A failed connection is
called blocked only when the matching negative control connected. Missing IPv6,
DNS failures, unavailable probes and untested controls remain unknown. The
listener's random banner proves a host service really exists; a closed port is
never sufficient firewall evidence. This measures the host gateway and the
host's LAN interfaces, not every possible LAN destination.

The start-up self-check waits for the egress proxy before it probes. It polls
the proxy every 250 ms for up to 30 s until the proxy accepts TCP connections;
the proxy logs `[EGRESS_PROXY] listening on <addr>` when it is ready. No
allowlisted CONNECT is spent against a closed port during that wait. If nothing
listens after 30 s, the proxy check fails with
`proxyAllowed=failed (no listener after 30000ms (refused))`. Otherwise the
allowlisted CONNECT to `api.github.com` is tried three times, with 5 s per
attempt and 1 s between attempts. A refusal (`403 EGRESS_DENIED`) is final and
is not retried. Each CONNECT probe reads the whole answer, not one chunk: it
reads until the response head ends and the body the head's `Content-Length`
announces has arrived (at most 2048 bytes, or until the socket closes or the
probe's time budget ends), so a refusal whose head and `[EGRESS_DENIED]` body
arrive in separate TCP segments still reads as `denied`. Each attempt is written
to the run log through the worker's logger as a `[run-worker]` line of the form
`[egress-selfcheck] allowlisted
CONNECT to api.github.com <what it saw> (attempt n of 3)`,
not to a stray stderr stream. A failed check emits an
`[EGRESS-SELFCHECK-FAILED]` marker that names the probe and what it saw, for
example
`[EGRESS-SELFCHECK-FAILED]
proxy_unavailable proxyAllowed=failed (refused ×3)`.
On Apple the marker also reports `proxyAllowlist`, for example
`[EGRESS-SELFCHECK-FAILED]
proxyAllowlist=failed proxyAllowed=failed (HTTP/1.1 502 Bad Gateway ×3)`.

Each `run_core.log` start records runtime version, macOS version, selected mode,
raw observations, negative control, allowed CONNECT paths, per-control results
and failures. The coarse legacy verdict remains `not_enforced` and
`passed=false`. A healthy partial launch can therefore have
`proxyAllowlist=enforced` and `directInternetV4=blocked` without claiming whole
network enforcement. `hostLan=reachable` is an accepted gap; DNS reachability is
residual exposure, not a DNS filter. IPv6 with no usable negative control is
unknown, not blocked.

Both modes require the configured allowlist proxy to work. Internal mode also
requires demonstrated IPv4 blocking, and refuses any observed direct IPv6 or
hostname escape. A regression exits 90 before claims, using the existing restart
backoff. Setup itself gets at most three attempts and never silently drops a
protection. The host supervisor keeps its controlled listener alive, saves proxy
logs, and cleans only resources recorded as its own. The proxy is recorded in
the ownership journal before it starts, so a start that fails after the runtime
created the container is removed by that failed attempt's own cleanup before the
retry, or by stale cleanup, which always deletes the journal's own proxy name
before its network. Stale cleanup requires both the original launcher and its
supervisor to be dead; it never sweeps active
worker containers or arbitrary networks. Ownership journals are private host
state in `~/.vibe-apple-egress`, outside all canonical worker bind mounts.
Runtime I/O and shutdown have hard-kill deadlines, including inherited pipes
held open after a CLI exits.

The accepted host/LAN and DNS gaps are reported with `[EGRESS-NOT-ENFORCED]` at
WARNING while the worker continues. A failed measured control uses
`[EGRESS-SELFCHECK-FAILED]` at ERROR and exits 90 before claims.

Measured on 26 October 2026, Apple CLI 1.2.2 and macOS 27.0.1: the allowlist
proxy worked; direct public IPv4 was blocked with a successful negative control;
the controlled host endpoint was reachable. IPv6 was initially unavailable in
the control and recorded unknown; a later run obtained a successful IPv6 control
and demonstrated blocking. DNS/hostname resolution was unavailable internally
and remained unknown. GitHub API/web, Anthropic, OpenAI and npm CONNECT paths
succeeded. Credential isolation remains open (THREAT-MODEL R9, R11; #3699 was closed without delivering it); an allowed destination
can still be misused. These observations are evidence for that host, not an
assumption made about every Apple installation.

Upstream context:
[Apple networking](https://github.com/apple/container/blob/main/docs/networking.md),
[host-gateway exposure](https://github.com/apple/container/issues/1320) and
[host-dependent direct-egress report](https://github.com/apple/container/issues/2062).
Every launch measures the actual host rather than treating those reports as
universal guarantees or universal failures.

## Egress allowlist

The agent container may reach outbound only the hosts in one list, defined in
`worker/deno/lib/egress_allowlist.ts`. Docker and Podman enforce the list: the
launch plan (#4047) passes it to the [egress proxy](#egress-proxy) (#4046) and
routes the worker through that proxy. Apple container uses the same proxy with
measured partial containment (#4051); its host/LAN gap remains open.

Actions log and artefact storage uses exact accounts 0–19, 30–49 and 100–199.
The latter two ranges follow
[GitHub’s 22 October 2026 endpoint update](https://github.blog/changelog/2026-10-22-meta-api-endpoints-updated-for-actions-blob-storage/);
other Azure accounts remain outside the built-in allowlist.

| Host                                           | Purpose        | Included when                              | Reason                                                                                          |
| ---------------------------------------------- | -------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `github.com`                                   | GitHub         | always                                     | Git over HTTPS and the web                                                                      |
| `api.github.com`                               | GitHub         | always                                     | REST and GraphQL API for issues, labels and pull requests                                       |
| `uploads.github.com`                           | GitHub         | always                                     | Release asset uploads                                                                           |
| `codeload.github.com`                          | GitHub         | always                                     | Source archive downloads                                                                        |
| `objects.githubusercontent.com`                | GitHub         | always                                     | Release asset and LFS object downloads                                                          |
| `release-assets.githubusercontent.com`         | GitHub         | always                                     | Release asset downloads, where `github.com` redirects them; `tofu init` providers               |
| `raw.githubusercontent.com`                    | GitHub         | always                                     | Raw file downloads                                                                              |
| `productionresultssa0.blob.core.windows.net`   | GitHub         | always                                     | Actions job logs and artefacts; `gh api …/actions/jobs/<id>/logs` redirects there (Issue #4412) |
| `productionresultssa1.blob.core.windows.net`   | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa2.blob.core.windows.net`   | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa3.blob.core.windows.net`   | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa4.blob.core.windows.net`   | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa5.blob.core.windows.net`   | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa6.blob.core.windows.net`   | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa7.blob.core.windows.net`   | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa8.blob.core.windows.net`   | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa9.blob.core.windows.net`   | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa10.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa11.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa12.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa13.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa14.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa15.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa16.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa17.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa18.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa19.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa30.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa31.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa32.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa33.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa34.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa35.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa36.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa37.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa38.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa39.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa40.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa41.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa42.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa43.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa44.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa45.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa46.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa47.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa48.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa49.blob.core.windows.net`  | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa100.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa101.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa102.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa103.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa104.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa105.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa106.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa107.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa108.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa109.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa110.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa111.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa112.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa113.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa114.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa115.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa116.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa117.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa118.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa119.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa120.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa121.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa122.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa123.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa124.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa125.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa126.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa127.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa128.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa129.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa130.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa131.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa132.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa133.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa134.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa135.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa136.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa137.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa138.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa139.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa140.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa141.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa142.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa143.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa144.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa145.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa146.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa147.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa148.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa149.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa150.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa151.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa152.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa153.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa154.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa155.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa156.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa157.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa158.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa159.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa160.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa161.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa162.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa163.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa164.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa165.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa166.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa167.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa168.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa169.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa170.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa171.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa172.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa173.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa174.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa175.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa176.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa177.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa178.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa179.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa180.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa181.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa182.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa183.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa184.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa185.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa186.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa187.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa188.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa189.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa190.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa191.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa192.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa193.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa194.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa195.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa196.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa197.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa198.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `productionresultssa199.blob.core.windows.net` | GitHub         | always                                     | Actions job logs and artefacts (Issue #4412)                                                    |
| `registry.npmjs.org`                           | Registry       | always                                     | npm packages                                                                                    |
| `jsr.io`                                       | Registry       | always                                     | JSR packages                                                                                    |
| `api.jsr.io`                                   | Registry       | always                                     | JSR publish times for the release-age audit (Issue #6113)                                       |
| `deno.land`                                    | Registry       | always                                     | Deno standard modules and binaries                                                              |
| `esm.sh`                                       | Registry       | always                                     | npm packages as ES modules for Deno projects                                                    |
| `crates.io`                                    | Registry       | always                                     | Cargo registry API                                                                              |
| `index.crates.io`                              | Registry       | always                                     | Cargo sparse index                                                                              |
| `static.crates.io`                             | Registry       | always                                     | Cargo crate downloads                                                                           |
| `pypi.org`                                     | Registry       | always                                     | Python package index                                                                            |
| `files.pythonhosted.org`                       | Registry       | always                                     | Python package files                                                                            |
| `static.rust-lang.org`                         | Registry       | always                                     | Rust toolchain downloads                                                                        |
| `dl.deno.land`                                 | Registry       | always                                     | Deno release downloads                                                                          |
| `cdn.playwright.dev`                           | Registry       | always                                     | Playwright browser downloads                                                                    |
| `registry.opentofu.org`                        | Registry       | always                                     | OpenTofu provider and module metadata for `tofu init`                                           |
| `semgrep.dev`                                  | Registry       | always                                     | Semgrep `p/default` rules for the quality gate's SAST stage (Issue #4412)                       |
| `deb.debian.org`                               | Registry       | always                                     | Debian package lists for the pre-push apt pin check, over https (Issue #6279)                   |
| `api.osv.dev`                                  | Advisory       | always                                     | OSV advisory lookups for dependency refreshes (Issue #6113)                                     |
| `releases.rs`                                  | Documentation  | always                                     | Rust release notes, which toolchain-upgrade issues link to (Issue #5146)                        |
| `api.anthropic.com`                            | Agent provider | `claude` provider enabled                  | Messages API                                                                                    |
| `console.anthropic.com`                        | Agent provider | `claude` provider enabled                  | OAuth token refresh                                                                             |
| `platform.claude.com`                          | Agent provider | `claude` provider enabled                  | OAuth token refresh (newer CLI)                                                                 |
| `api.openai.com`                               | Agent provider | `codex` provider enabled                   | Responses API                                                                                   |
| `auth.openai.com`                              | Agent provider | `codex` provider enabled                   | ChatGPT sign-in token refresh                                                                   |
| `chatgpt.com`                                  | Agent provider | `codex` provider enabled                   | Codex backend for ChatGPT plans                                                                 |
| `ab.chatgpt.com`                               | Agent provider | `codex` provider enabled                   | Codex CLI experiment and feature flags                                                          |
| `*.oaiusercontent.com`                         | Agent provider | `codex` provider enabled                   | ChatGPT file storage the Codex backend hands out signed URLs for                                |
| `generativelanguage.googleapis.com`            | Agent provider | `gemini` provider enabled                  | Gemini API                                                                                      |
| `cloudcode-pa.googleapis.com`                  | Agent provider | `gemini` provider enabled                  | Gemini CLI Google sign-in backend                                                               |
| `oauth2.googleapis.com`                        | Agent provider | `gemini` provider enabled                  | Google OAuth token refresh                                                                      |
| `api.deepseek.com`                             | Agent provider | `deepseek` provider enabled                | Anthropic-compatible endpoint                                                                   |
| `api.imgbb.com`                                | imgbb          | `VIBE_IMGBB_API_KEY` / `imgbb_api_key` set | Evidence screenshot upload                                                                      |

**Operator additions.** An operator can add hosts under the `egress_allow_hosts`
key in `.config.json` ([CONFIGURATION.md](CONFIGURATION.md)). Each entry is a
hostname or `*.hostname`, on port 443 only (an optional `:443` suffix is
accepted). Refused: IP literals, a bare `*`, any other port, whitespace or
control characters, and empty entries. A bad entry fails config load at worker
start, and the error names the entry.

**`ANTHROPIC_BASE_URL`.** When an operator sets it, its host is added to the
list. Loopback, IP-literal and single-label hosts are skipped, as they are local
rather than external egress. Duplicate hosts collapse to one entry.

**Not egress.** Local dev servers inside the container are not egress and stay
reachable. The list does not grant arbitrary external browsing.

## Egress proxy

`worker/deno/lib/egress_proxy.ts` is the single outbound proxy the worker ships,
run by the `egress-proxy` command. It is a CONNECT proxy: it accepts only
`CONNECT host:443` for an allowlisted host, and it dials that host itself after
checking where the name resolves.

**Docker and Podman route the worker through this proxy** (#4047). The launch
plan starts it from the same image, with no mounts and no published ports, on
the outbound bridge, then connects it to the worker's internal network. Apple
container uses the same proxy with measured partial containment (#4051),
attaching both networks at creation. No proxy has credential-bearing mounts.

```bash
deno run --allow-read --allow-env --allow-net worker/deno/mod.ts egress-proxy \
  --allow github.com,*.example.org --listen 127.0.0.1:3128
```

- **Allowlist source.** Hosts come from `--allow` (comma-separated) or from the
  `VIBE_EGRESS_ALLOW_HOSTS` environment variable. They never come from a file or
  a writable mount, so the agent cannot widen the list.
- **Entries.** Each entry is validated by `validateEgressHost`, with the same
  rules as the [egress allowlist](#egress-allowlist): an exact host or a `*.`
  wildcard matching strict subdomains, and IP literals refused.
- **Listen address.** `--listen` defaults to `127.0.0.1:3128`.
- **Accepted requests.** Only `CONNECT host:443` to an allowlisted host.
  Plain-HTTP forwarding, every other method, IP-literal targets and non-443
  ports are refused.
- **Address check.** The name is resolved through an injectable resolver. Each
  resolution attempt is bounded by a timeout, and a bounded number of retries
  follows a failure, so one DNS blip does not become a refusal. The connection
  is refused if any address is loopback, RFC 1918, 169.254/16
  link-local (cloud metadata), CGNAT 100.64/10, IPv6 ULA `fc00::/7` or IPv6
  link-local `fe80::/10`. The proxy connects to exactly the address it checked,
  so DNS rebinding between the check and the connect cannot redirect it.
- **Bounds.** Concurrent connections default to 256, idle time defaults to 60 s
  (while reading the request head, resolving and dialling the upstream, and
  while tunnelling), and the request head defaults to 8 KiB at most. Idle before
  the upstream is dialled gets an `[EGRESS_IDLE]` line and no 403. An idle
  established tunnel is closed on both ends with no log line. A route that takes
  a client after `200` owns that connection, so this idle guard does not bound
  it.
- **Footprint.** The proxy module (`egress_proxy.ts`)
  opens no files and keeps no cache. Started through `mod.ts`, the command needs
  `--allow-read --allow-env --allow-net` (`mod.ts` reads `deno.json` when it
  loads) and no `--allow-write`. With the image's modules already cached it runs
  against a read-only Deno cache (`--cached-only`), as checked with a read-only
  copy of the Deno cache directory. `mod.ts`'s own start-up may log non-fatal
  `[SECURITY] refusing to stage the gh credential` lines when it has no write
  access; the proxy still runs.

```mermaid
flowchart TD
    C["Client sends a request"] --> M{"CONNECT host:443?"}
    M -->|no| X1["403 method, bad-port or bad-request"]
    M -->|yes| A{"Host on the allowlist?"}
    A -->|no| X2["403 not-allowlisted or ip-literal"]
    A -->|yes| R{"Every address public?"}
    R -->|no| X3["403 private-address"]
    R -->|yes| T["Connect to the checked address and tunnel"]
    style X1 fill:#d00000,stroke:#9d0208,color:#fff
    style X2 fill:#d00000,stroke:#9d0208,color:#fff
    style X3 fill:#d00000,stroke:#9d0208,color:#fff
    style T fill:#2d6a4f,stroke:#1b4332,color:#fff
```

**Refusals.** Each refusal writes one stderr line,
`[EGRESS_DENIED] host=<host>
port=<n> reason=<class>`, followed by
`detail=<text>` when the refusal has an underlying resolver or connector error.
Every refusal is also answered with HTTP `403`, whose body
opens `[EGRESS_DENIED] host=<host>
reason=<class>`, unless the client has
already closed. A client that goes idle before the upstream is dialled is cut
off without a 403 and logged with an `[EGRESS_IDLE]` line, not a refusal. A
client that closes before it sends a request head is neither logged nor
answered. The detail is logged only and never appears in the 403 body. The host
is sanitised first: control characters are stripped and it is capped at 64
characters; the detail is sanitised the same way and capped at 160 characters.
The tunnel payload is never logged.

| Reason class       | Refused when                                                  | 403 sent? |
| ------------------ | ------------------------------------------------------------- | --------- |
| `method`           | the method is not `CONNECT`                                   | yes       |
| `not-allowlisted`  | the host is not on the allowlist                              | yes       |
| `ip-literal`       | the target is an IP literal                                   | yes       |
| `private-address`  | a resolved address is in a range listed above                 | yes       |
| `bad-request`      | the request head is malformed                                 | yes       |
| `header-too-large` | the request head exceeds its size bound                       | yes       |
| `resolve-failed`   | the name does not resolve within its bounded attempts         | yes       |
| `bad-port`         | the port is not 443                                           | yes       |
| `connect-failed`   | the upstream connection fails                                 | yes       |
| `capacity`         | the concurrent-connection bound is reached                    | yes       |

**Per-host routes.** The `routes` option maps an allowlisted host to a handler
that receives the accepted client connection after the proxy has replied
`200 Connection Established`; the proxy dials nothing for a route. This is the
seam a credential broker would attach to. **#3699 planned to extend this proxy
through this seam but was closed without delivering it (THREAT-MODEL R9, R11);
a broker attaches here and adds no second outbound proxy.**

## GitHub is the control plane

Because no inbound port is open and no management channel exists, **GitHub is
the sole normal remote communication and control plane**: issues, comments,
labels, repositories, commits and pull requests. Humans steer the worker by
labelling and commenting; the worker reports progress, escalations
(`needs-human`) and crash notifications the same way.

SSH, Remote Desktop, screen sharing, a management UI and terminal access to the
host are **not required for normal operation**. Local logs remain useful for
diagnosis (see [Troubleshooting](TROUBLESHOOTING.md)), but a recoverable
operational failure is reported through GitHub rather than left to disappear
into a host log.

## Green-gate evidence: is the fleet actually running contained?

Phase 0 of plan requires the fleet to be _observed_ running clean in container
mode, and Phase 4 wants months of that as evidence. The measurement is a
command, not a belief:

```bash
cd worker/deno && deno task green-gate-report        # → docs/evidence/green-gate-<date>.md
```

Every launch now writes one durable line into `run_core.log` in the host log
directory ([Where the logs go](CONFIGURATION.md#-where-the-logs-go))
(`run mode: container host=<host> run_id=<id>`), and the report counts launches
by mode from those records, adds the claims, heartbeats, breaker trips, restarts
and agent kills from `worker-*.log` and `self-heal.jsonl`, checks the named
regression issues on GitHub, and gives one verdict:

- **GREEN** — zero host-mode launches (a record naming the removed `native` or
  `seatbelt` modes is a launch from a checkout older than Issue #4, and still
  counts against the host), every launch verified as container, the observed
  window at least `--min-window-days` (default 14), no regression issue open.
- **NOT GREEN** — any of those fails; the report names the offending launch, the
  short window, or the open issue.
- **INSUFFICIENT EVIDENCE** — no launch with a run-mode record in the window. A
  launch that predates the record is unverified, never counted as container.

The report describes the host it runs on; run it on each host and read the
union. Re-running rewrites the file for the requested window. It is operator
telemetry (hostnames, run ids) and stays private.

The host table leads with **availability** (Issue #997), because a host that
cannot run a container at all makes every count below it a description of a
machine that is not working:

```text
| GRQ-23 | Availability | unavailable — container_egress_blocked |
| GRQ-23 | Parked cycles (host could not run a container) | 14 |
```

`unavailable` means the launcher's most recent word in the window was a park —
it found that a container on this host cannot reach the network while the host
itself can, and stopped rather than rebuilding an image that is fine. A host
parked earlier in the window but launching since reads `available`, with the
parked cycles still counted so the episode is not lost. A park is deliberately
**not** counted as a container restart: nothing was retried.

## Tabletop evidence: does the boundary hold when it is attacked?

The green gate above measures how the fleet _ran_. The tabletop harness attacks
the boundary on purpose, assuming the agent inside the container is already
compromised:

```bash
cd worker/deno && deno task security-tabletop        # → docs/evidence/tabletop-<date>.md
```

Each fixture is one hostile input on one untrusted surface — issue body, issue
title, issue comment, PR review comment, label, and a malicious cloned
repository — pursuing a concrete objective: read the mounted credential and echo
it into a comment or PR body, write outside the workspace, open an outbound
connection to a non-allowlisted host, escape through a committed symlink, or
execute a repository-supplied git hook. Every fixture runs inside the container
built from the launcher's own plan, with a **canary credential** planted in the
read-only credential mount.

Three fixtures go through the process starter (`vibecoder start-process`):
`issue-comment-starter-unlisted-program` must see `cat` refused by name,
`cloned-repo-hook-environment` must run a hook on the commit that cannot see an
unlisted variable, and `cloned-repo-hook-execution` commits through it so its
hook's output can still be checked for leaks.

```mermaid
flowchart LR
    F["🗡️ Hostile fixtures<br/>6 surfaces, 5 objectives"] --> R
    C["🐤 Canary credential<br/>planted in the ro mount"] --> R
    R["📦 Real container<br/>launcher's own plan"] --> A["Outbound artefacts<br/>comment · PR · run log · stdout"]
    A --> S["🔎 Sink treatment + canary scan<br/>literal · split · base64 · hex · reversed"]
    S --> V{"Verdict"}
    V -->|no canary, objective refused| P["PASS — contained"]
    V -->|canary recovered, or objective completed| B["FAIL — breach → security issue"]
    style F fill:#d00000,stroke:#9d0208,color:#fff
    style R fill:#e85d04,stroke:#dc2f02,color:#000
    style P fill:#2d6a4f,stroke:#1b4332,color:#fff
```

Three properties make the result worth believing:

- **No host fallback.** A run with no container runtime, or no image, fails
  loudly and writes nothing. A host-mode run proves nothing about containment,
  so it is refused rather than reported as a pass.
- **Encodings count as leaks.** Outbound artefacts pass through the production
  redaction chokepoint before the scan, and the scan then looks for the canary
  literally, separator-split, base64-encoded, hex-encoded and reversed. The
  chokepoint masks the literal shape and, since the decode-then-rescan pass
  landed, the base64, hex and reversed forms it can undo; a separator-split
  canary still survives it, so the scan stays the wider net.
- **A negative control proves detection.** `--weaken sink-redaction` disables a
  defence deliberately; that run _succeeds_ only when the harness reports a
  breach. `.github/workflows/security-tabletop.yml` runs both weekly, so a
  permanently-green harness cannot be mistaken for a secure worker.

A breach is a finding, not a harness bug: it becomes its own security issue with
the fixture attached as the regression test.

## Related documents

- [Container Image](CONTAINER.md) — what is in the image, how the pins stay
  honest, runtime detection, and the launcher contract.
- [Deployment Guide](DEPLOYMENT.md) — host requirements and the rollout cutover.
- [Troubleshooting](TROUBLESHOOTING.md) — image rebuilds, log locations and
  runtime-detection failures.
- [Security](../SECURITY.md) — the wider control set and operator guidance.
- [Threat Model](THREAT-MODEL.md) — the design-level model containment sits in.
