# 📦 Vibe Coder worker image

Design rationale for `container/Containerfile`. The prose lives
here rather than in the Containerfile because Apple `container` rejects
Dockerfiles over 16384 bytes (apple/container) — and within a few bytes of
that cap the build fails with an unexplained `Stream unexpectedly closed`
instead of the named error. `worker/deno/tests/container_manifest_test.ts`
enforces a size margin on the Containerfile; keep new commentary here.

## Supply-chain posture

Standard OCI instructions only, so the file builds identically under Apple
`container`, `docker build` and `podman build`. Every version installed is
pinned in `container/tools.json`; `container_manifest_test.ts` fails the
quality gate when the two drift apart. Both base images are registry-qualified
(`docker.io/library/ruby`, `docker.io/denoland/deno`) — Docker guesses Docker
Hub for a short name, but Podman's default `short-name-mode = "enforcing"`
refuses to, so an unqualified reference fails to build on a fresh host with no
`unqualified-search-registries` (Issue #728). They are pinned by
immutable digest and every downloaded tool is verified against a recorded
SHA-256, so nothing in the build resolves to "whatever upstream published
most recently". Tarballs from npm are downloaded and checksum-verified first,
then installed from the local file with `--ignore-scripts` — `npm install
<name>@<version>` would take upstream's word for the bytes and run lifecycle
scripts as root.

## Base image

The base is the official Ruby image (itself built on `buildpack-deps:trixie`)
for two historical reasons: the Pages scripts under `.github/scripts/*.rb`
needed ruby >= 3.1 for `Psych.safe_load_file`
— those scripts went with the publishing pipeline in Issue #1344, and moving
off the Ruby base is tracked in Issue #1376 — and git >= 2.41 is required for
`--end-of-options` to be dropped from argv rather than taken as a revision. The image already ships
bash, GNU coreutils (so `timeout` resolves without the macOS `gtimeout`
fallback), git, curl and ca-certificates, which is why there is no
package-manager install step to rot.

## Exact apt pins and the mirror check

The one apt install left, `sudo` (pinned by `SUDO_VERSION`), is an exact
version pin, and it stays one: no unpinned or floating fallback. Debian keeps
only the newest version of a package in each suite, so a security update
removes the pinned version from the mirror, and from then on every
`container-build` job fails with `E: Version '…' for 'sudo' was not found`,
including on pull requests that never touched the pin. That happened on
2026-11-23 (#5448) and again on 2026-12-23 (Issue #6279).

Three checks now meet a vanished pin before a feature PR does. Each dry-runs
`apt-get install -s` of every exact pin inside the image the pin installs
into, as an unprivileged user, with the package lists in a temporary
directory (`worker/deno/lib/container_apt_pins.ts`):

| Where | When | On a vanished pin |
| ----- | ---- | ----------------- |
| `.github/workflows/container-apt-pins.yml`, `scheduled` job | Daily, and on a manual run of the default branch | Fails, and files one refresh issue titled *Container image apt pin is no longer on the Debian mirror* (or leaves the open one the Actions bot filed) |
| The same workflow, `check` job | A pull request that changes the Containerfile | Fails, about ten minutes before `container-build` would |
| The worker's pre-push gate (`pre_push_apt_pins.ts`) | A push that changes a tracked Containerfile or Dockerfile | Blocks the push |

The dry run reads the image's configured sources, rewrites their `http://`
URIs to `https://` so the fetch is a CONNECT on port 443 (all the worker's
egress proxy tunnels), and gives apt an empty dpkg status, so the version the
running image already has installed does not count as available.
`deb.debian.org`, the one host the image's sources name, is on the built-in
egress allowlist ([CONTAINMENT.md](CONTAINMENT.md)).

The pre-push stage uses the running image's own apt, so it checks only pins
whose stage is built from the running image's base (same name and tag, read
from the image's copy of `tools.json`). Where it cannot check (outside the
image, another base, or a mirror that does not answer), it prints a
`[PRE_PUSH_WARNING]` line instead of blocking; the CI checks still run. The CI
checks fail on lists that could not be fetched too, so a run that checked
nothing is never green.

The refresh issue carries no dispatch label, because the fleet does not take
`work-on` from the Actions bot: label it `work-on` to hand it to the fleet. To
refresh a pin, find the version the mirror carries now inside the base image
(`apt-get update && apt-cache policy sudo`), set the `ARG` to that exact
version, and confirm from the repository root with:

```bash
deno run --allow-read --allow-env --allow-run worker/deno/mod.ts \
  container-apt-pins --runtime docker
```

## Layer order

Node.js is installed ahead of the coding-agent provider layer because a
provider whose CLI ships as a JavaScript bundle needs the runtime at install
time. The monitored-repository toolchains come last of the install steps: the
worker-runtime layers above are untouched by a toolchain bump, so bumping a
version reuses their cache. Within that block the order is least-to-most
churn — the static analysers move rarely; Rust moves every few weeks and is
the largest download, so it sits last and a Rust bump rebuilds only itself.

The fetch-verify-extract toolchains in that block are **fragments**
(Issue #1594): `COPY toolchains/*.sh` puts them in the image, then
`RUN bash /tmp/install-toolchains.sh shellcheck,actionlint,cargo-deny,gitleaks,pwsh,bats-core,codespell,uv,pyyaml,codegraph,rtk,tokeneconomizer,aws-cli,aws-emulator,opentofu`
and a separate `RUN … rust` install them, so the two layers keep the
least-to-most-churn split while the Containerfile carries ids instead of `ARG`
blocks. `markdownlint-cli2`, `cspell` and `graft` sit between the two runs, unchanged —
all are installed from npm, not fetched and extracted, and all are after the
Node/npm layer they depend on rather than immediately after it, so bumping
either reuses the provider and fragment layers' cache. The Rust run removes the
installer and the fragments once it is done, so none of them survive into the
finished image.

`RTK_TELEMETRY_DISABLED=1` and `RTK_SUPPRESS_HOOK_WARNING=1` are set image-wide
before that first run (Issue #2381), as `POWERSHELL_TELEMETRY_OPTOUT` is. RTK
does not honour `DO_NOT_TRACK`, so telemetry needs its own switch, and the
binary honours that one. The second asks for RTK's daily missing-hook warning
to stay off stderr — noise in a container where the hook reaches the agent CLI
through an explicit `--settings` path rather than the CLI's own user settings
file. v0.49.0 read no such variable (it throttled the warning by a stamp file
under RTK's data dir); the 1.0.1 binary referenced it and the 1.4.0 source the image now pins still reads
it. Setting both before the install keeps the fragment's own
`rtk --version` probe quiet too.

`floci` was removed from the image in Issue #6067 because Floci 2.3.0 sits
inside the vulnerable range of two critical advisories (CVE-2026-156316 and
CVE-2026-156317, fixed in 2.7.0). `container_manifest.ts` refuses a Floci
image, tool, toolchain id or command, and its Containerfile check refuses a
`FROM`, `COPY --from` or `--mount from=` naming a Floci image. Both CI image
builds (amd64 and arm64) run `.github/scripts/retired-tools-absent.sh`, which
fails when any file or directory named `floci` or `floci-*` is in the built
image.

`tokeneconomizer` is the Microsoft TokenEconomizer plugin the worker's own
trial drives (Issue #4955, parent #4953; the protocol is in
[TOKEN-ECONOMIZER-TRIAL.md](TOKEN-ECONOMIZER-TRIAL.md)). It is Apache-2.0
licensed, and the image carries one commit,
`264e7a7f32f0112a06aa83a97b9c2c4681563968` (package version 0.1.0). The pin is
that commit's GitHub source archive, checked against the sha256 recorded in
`container/tools.json` (`4ace6dc1c945e79841163279d0d54a58fab71cbcab08569e6941b63c26154f9a`)
before anything is extracted. It is never cloned at run time. Only the
archive's `plugin/` and `tokeneconomizer/` trees are installed, under
`/opt/tokeneconomizer` (`experiments/` is not), so the plugin's relative
`lib/tokeneconomizer` symlink still resolves. A `tokeneconomizer` wrapper on
the PATH answers `--version` with the pinned version and commit and otherwise
execs the plugin's `te` command line. The package declares
`requires-python >=3.10`, and the build fails unless the image's `python3`
meets that floor. It is off by default, and the image does not run the plugin.
The worker loads it only on a host that sets `token_economizer.enabled` in the
`token_economizer` config block (#4955, #4956), as described below.

### How the worker loads the plugin

On a host that enables it, the worker adds `--plugin-dir /opt/tokeneconomizer/plugin`
to the Claude argv of the implementation, PR-feedback and CI-fix runs, including
Claude executors under external orchestration. Manager, reviewer and verifier
calls and the other providers get no plugin. The pinned launcher's `TE_PYTHON` interface selects
the worker's audited hook adapter, which bounds and fences context without
modifying the archive. The environment, failure isolation, remaining controller
protection gap and real-CLI check are in the
[TokenEconomizer trial protocol](TOKEN-ECONOMIZER-TRIAL.md), section 1.

## Node and npm

Node and npm are pinned as two separate toolchains. The Node tarball bundles
an npm of its own — 11.17.0 for Node 24.19.0 — so before Issue #475 the image
carried whatever the runtime shipped and every build logged npm's
"New major version available" notice. `container/tools.json` now gives `npm`
its own entry. `container/toolchains/npm.sh` installs that tarball over the
bundled copy after verifying its checksum and checks the effective version on
PATH. CI reuses that fragment; generated Node workflows embed the same
manifest pin and checksum.

Every layer that runs `npm install -g` points `npm_config_cache` at
`/tmp/npmc` and deletes that directory in the same `RUN` (Issue #1015). The
layer is exactly as small as it was when each of the three layers ended with a
cache-clean instead, and the build log is three lines shorter: modern npm
refuses to empty its cache without the protections-off flag and warns whenever
it is given one, so those three warnings fired on every build, for ever, and
trained the operator to skim the log that is the first thing read when an image
build fails. At run time the entrypoint repoints `npm_config_cache` at the
durable state root, so the image-level default only ever applies during the
build and in the degraded no-durable-root path.

The two are still coupled: npm 12 declares
`engines.node: ^22.22.2 || ^24.15.0 || >=26.0.0`, so a `NODE_VERSION` bump has
to land a Node that npm's `engines` still accepts. The build fails loud on
either half — the shared `container/toolchains/npm.sh` installer asserts `npm --version`
reports the manifest version,
and `.github/workflows/container-build.yml` re-checks every toolchain's pinned
version against the built image.

## Graft — WASM graph retrieval

Graft 0.31.0 (`@nanonets/graft`) builds the worker's code graph through
`web-tree-sitter` and WASM grammars. It no longer depends on the seven native
addons the 0.25.0 layer rebuilt. The image verifies the npm tarball before
`npm install -g --ignore-scripts`; no native rebuild or script allow-list is
needed. The top-level checksum covers the tarball, while its transitive
packages still resolve from npm at build time.

The layer runs `container/verify-graft.sh`, which checks `graft --version`
against `GRAFT_VERSION`, then builds a
synthetic TypeScript graph and requires `graft ask --source greeting` to return
the source definition. This exercises grammar loading and retrieval on each
built architecture. The normal start-up self-check also checks the version.
`DO_NOT_TRACK=1` remains image-wide for the build and worker invocations.
The worker's [process starter](EXTENDING.md#starting-a-process) builds each program's environment
from a list, so it names this and the image's other switches there
(`COMMON_ENV_NAMES` in `container/vibecoder/src/start_process.rs`). A test fails
when the `Containerfile` sets an `ENV` that the list leaves out, unless the test
names it as the worker's own.

The refresh also exercised `collectGraftContext` with the actual 0.31.0
package on Linux ARM64 / Node 24.24.0: it returned an `ok` result, two graph
nodes and the expected source bundle. This host check does not replace the
container builds; see [the refresh audit](audits/container-refresh-6017.md).

## AWS Emulator and `aws-emulator-run`

Issue #5109 adds the official AWS Emulator and a helper that runs a test
command against it. Floci was removed from the image in Issue #6067, so anything still
using it must move to the AWS Emulator. VibeCoder's own CloudFormation CI now runs on
the AWS Emulator (`infra/cloudformation/test-aws-emulator.sh` via
`.github/workflows/aws-emulator.yml`, Issue #5110), and `container-build.yml`
runs the same script as `agent` in a fresh container of the built image. The
coding standard and the agent and reviewer prompts carry the AWS
integration-testing policy (#5111); the best-practices detector and migration
findings are delivered (#5112).

### What is installed

- `aws-emulator` 1.0.1353 is the official prebuilt Debian package, not compiled
  from source: upstream documents roughly 100 GB of build space. The fragment
  downloads the versioned package, checks its sha256, extracts it with
  `dpkg-deb -x` to `/opt/aws-emulator`, and links `/usr/local/bin/aws-emulator`.
- `aws-cli` 2.44.6 is the pinned AWS CLI v2 that the smoke test and the helper
  use, installed under `/usr/local/aws-cli` with `aws` in `/usr/local/bin`.
- `EMULATOR_TELEMETRY=off` is set image-wide.

### Pin ownership

Both pins live in `container/tools.json` (`version`, `packageRevision` for the
emulator, and per-architecture `sha256`), and the fragments
`container/toolchains/aws-emulator.sh` and `container/toolchains/aws-cli.sh`
read them. The emulator URL is the versioned form,
`.../aws-emulator/packages/aws-emulator/LTS/aws-emulator_<version>-<packageRevision>_<arch>.deb`;
the image never uses `LTS/latest` or any other floating name.

The checksums were computed from a host that can reach `downloads.aws.com` and
`awscli.amazonaws.com`, because the worker container's egress proxy refuses
both. A bump repeats that and respects the 24 hour quarantine. For the emulator,
`LTS/versions.json` lists the published builds and each package has a `.sig`
file; verify it against the key fingerprint in the AWS Emulator user guide
before hashing. Upstream publishes several builds a day.

### The `aws-emulator-run` contract

`container/aws-emulator-run.sh` is installed as `/usr/local/bin/aws-emulator-run`:

```text
aws-emulator-run [--ready-timeout SECONDS] [--timeout SECONDS] -- COMMAND [ARG...]
aws-emulator-run [--ready-timeout SECONDS] [--timeout SECONDS] --smoke
```

`SECONDS` is an integer from 1 to 86400. The defaults are `--ready-timeout 60`
and `--timeout 1800`.

| Exit | Meaning |
| ---- | ------- |
| COMMAND's own code | COMMAND ran |
| 0 turned into 1 | COMMAND passed but cleanup failed |
| 2 | Usage error |
| 3 | Refused account (root, `vibe`, or a name added through `AWS_EMULATOR_RUN_REFUSED_USERS`) |
| 4 | A required runtime is missing: `aws-emulator`, `curl` or `setsid` (and `aws` for `--smoke`) |
| 5 | The emulator failed to start, exited early, was not ready and verified within `--ready-timeout`, or stopped while COMMAND ran (even if COMMAND exited 0) |
| 124 | COMMAND exceeded `--timeout` |
| 128+N | The helper received signal N (TERM is 143, INT is 130) |

Every failure the helper itself reports is one stderr line starting
`[aws-emulator-run] FAILED:` that names the cause. Every such line quotes the
emulator's own cause: the log lines matching `error`, `failed`, `panic`,
`refus`, `denied`, `cannot`, `unable` or `in use`, or the last 3 lines when none
match. Credential values and emulator key ids are masked as `<redacted>`. This
applies both to an early exit and to a readiness timeout. Once the emulator has
exited, early or while COMMAND runs, the line first names its status:
`exit status N`, or `killed by signal K (NAME)` when a named signal ended it.
The log lines follow after `emulator log:`. A readiness timeout names no
status, because the emulator is still running. When the emulator stops while
COMMAND runs, the helper reports `emulator stopped while COMMAND
ran` and exits 5, even when COMMAND exited 0.

```mermaid
sequenceDiagram
    participant C as Caller
    participant H as aws-emulator-run
    participant E as aws-emulator
    participant T as Test command
    C->>H: run -- COMMAND
    H->>H: refuse root and refused users
    H->>E: start, scrubbed env, 127.0.0.1, port 0
    E-->>H: writes config, credentials and ca.pem
    H->>E: health check verified against this run's ca.pem
    E-->>H: ok
    H->>T: run with the test environment
    T->>E: TLS and SigV4 requests
    T-->>H: exit code
    H->>E: TERM, then KILL after 10 s
    H->>H: remove state directory
    H-->>C: COMMAND's exit code
```

Behaviour, in order:

1. **Refused accounts.** Root (uid 0) and `vibe` (the credential-bearing worker
   account) are always refused. `AWS_EMULATOR_RUN_REFUSED_USERS`
   (space-separated) only adds further refused account names; it can no longer
   remove `vibe`. A refused account exits 3 and the emulator is never started.
2. **Private state.** Each run makes `${TMPDIR:-/tmp}/aws-emulator-run.XXXXXX`
   with mode 700 and keeps the emulator's `HOME` and log inside it. The root
   filesystem may be read-only; only `TMPDIR` (or `/tmp`) must be writable.
3. **Loopback only.** The emulator starts as
   `aws-emulator -b 127.0.0.1 -p 0 -t off -a on`, so the OS picks a free port
   and no listener leaves loopback. Authentication stays on.
4. **Scrubbed emulator environment.** It starts under `env -i` with only
   `PATH`, `HOME`, `LANG` and `EMULATOR_TELEMETRY=off`, so no `AWS_*` or other
   inherited variable reaches it.
5. **Readiness is an identity check, and it is bounded.** Ready means the emulator has published
   `config`, `emulator_credentials` and `ca.pem` for exactly one port, and
   `https://127.0.0.1:<port>/__admin/health` answers `ok` when verified against
   this run's own `ca.pem`. Another run's CA fails that check, so the endpoint is
   provably this run's emulator. There is no pre-start version probe. Each health probe is bounded
   to 2 seconds, so a not-ready run returns within
   `--ready-timeout` plus about 2 seconds.
6. **Test environment.** In a subshell, only for COMMAND, the helper unsets every
   variable beginning `AWS_` and every variable beginning
   `ECS_CONTAINER_METADATA_URI`. It then sets `AWS_CONFIG_FILE`,
   `AWS_SHARED_CREDENTIALS_FILE`, `AWS_PROFILE=default`, `AWS_ACCESS_KEY_ID` and
   `AWS_SECRET_ACCESS_KEY` (the generated values), `AWS_ENDPOINT_URL`
   (`https://127.0.0.1:<port>`), `AWS_CA_BUNDLE`, `AWS_REGION` and
   `AWS_DEFAULT_REGION` (`us-east-1`), `AWS_EC2_METADATA_DISABLED=true`,
   `AWS_SDK_LOAD_CONFIG=1`, `NODE_EXTRA_CA_CERTS`, `EMULATOR_TELEMETRY=off` and
   `AWS_EMULATOR_STATE_DIR` (scratch space for the test). `JAVA_TOOL_OPTIONS`
   contains only the emulator's PKCS#12 trust store options; inherited
   `JAVA_TOOL_OPTIONS`, `_JAVA_OPTIONS` and `JDK_JAVA_OPTIONS` are cleared, and
   `NO_PROXY` and `no_proxy` gain `127.0.0.1,localhost`. The helper's own and the
   caller's environment are untouched, and the secret is never printed.

   Trust is per SDK: `AWS_CA_BUNDLE` (the CLI, Python botocore and other SDKs
   that read it), `NODE_EXTRA_CA_CERTS` (Node) and the `JAVA_TOOL_OPTIONS` trust
   store (JVM). The helper does not set `SSL_CERT_FILE`, because that would
   replace the system trust store for everything the test runs. A Rust test
   using the AWS SDK for Rust must load `$AWS_CA_BUNDLE` into its own client
   configuration, since that SDK does not read the variable.
7. **No real credential source remains.** Every profile, token, container and
   metadata credential variable is gone, so a client that ignores the endpoint,
   or one pointed explicitly at real AWS, presents emulator-generated keys that
   real AWS rejects. Nothing falls back to AWS or Floci.
8. **Bounded run.** COMMAND runs with stdin passed through and is bounded by
   `--timeout`. A required `setsid` supervisor retains the command process group
   until cleanup; no timeout-tool fallback can make the run unbounded.
   The emulator's own `--idle-timeout` is set to the run and readiness limits
   plus 60 seconds.
9. **Signals and cleanup.** On INT, TERM or HUP the helper stops COMMAND, cleans
   up, and exits 128+N. It signals only COMMAND and the emulator it started.
   On every exit, including success and command failure, cleanup sends TERM
   to the retained command group, then KILL after a one-second grace. Cleanup sends TERM to the emulator, waits up to 10
   seconds, then KILLs it, and removes the state directory. If the directory
   survives, the helper prints `FAILED` and exits non-zero, turning a 0 into 1.
10. **Simultaneous runs.** Port 0 and a per-run state directory mean two runs
    never share a port, credentials, CA or files.
11. **`--smoke`.** The helper runs itself as the command: `aws sts
    get-caller-identity` must report account `000000000000`, then a randomly
    named bucket gets a create, put, get (bytes compared), delete-object and
    delete-bucket, all over verified TLS with SigV4. It ends with
    `[aws-emulator-run] smoke passed: <emulator version line>`.

### Build-time proof

The Containerfile runs `runuser -u agent -- aws-emulator-run --smoke` on every
built architecture. A built image whose `agent` account cannot complete the
TLS-verified write-read-delete does not exist.

### Limits and recovery

- State is in memory and is lost when the emulator exits.
- The image grows by roughly 1 GB (the amd64 binary is about 1.05 GB, arm64
  about 0.96 GB) plus the CLI.
- A stuck run is bounded by `--timeout` and the emulator's `--idle-timeout`.
- If the helper itself is SIGKILLed, its state directory
  `${TMPDIR:-/tmp}/aws-emulator-run.*` is left behind. It sits on a per-launch
  tmpfs, so a fresh launch starts clean; otherwise remove it by hand.
- A failed readiness prints the emulator's own cause line.

## Upgrading a pinned tool from an older image

A worker never replaces a binary in its running image. When a branch raises the
ShellCheck pin in `container/tools.json` together with the CI requirement, the
pre-push gate lints with the installed version and logs a `[PRE_PUSH_WARNING]`
that CI checks the new one in the candidate image. This applies only when the
installed version is the one the running image was built with and the branch's
manifest pins exactly the version CI requires. Any other difference is still a
`ShellCheck version mismatch` and stops the push (Issue #6017).

## Coding-agent providers

The providers are a separable layer selected as a comma-separated *set*
(quorum mode needs several agent CLIs in one image): the build runs one
fragment from `container/providers/` per requested id, in order. Adding a
provider means adding a fragment plus a `container/tools.json` `providers`
entry — the base definition does not change. An empty list, a malformed or
duplicate id, an id with no fragment, or a failing fragment aborts the build
loudly, naming the fragments that do exist (`install-providers.sh`,
). The default set is the manifest's `installedProviders`
(gate-checked), and the set is part of the hashed definition, so changing it
changes the image tag rather than reusing a tag whose contents
differ.

The launchers pass the deployment's own set (Issue #729). The launch plan
resolves `.config.json`'s `agent_providers` **once** — the same resolution that
decides which credential directories are mounted — and carries it into the
build as `--build-arg AGENT_PROVIDERS=<ids>`, so a Codex-only configuration
builds a Codex image instead of taking the Claude default. That value is mixed
into the image tag as well, so a host that switches providers rebuilds rather
than reusing an image with the wrong agents baked in. A set that is already the
manifest's `installedProviders` passes no argument and hashes nothing extra, so
the default fleet build and its tag are byte-for-byte unchanged.

```mermaid
flowchart LR
    C[".config.json<br/>agent_providers"] --> R["enabledAgentProviders()"]
    R --> M["read-only credential mounts"]
    R --> A["--build-arg<br/>AGENT_PROVIDERS=codex"]
    R --> T["image tag"]
    A -->|the image default| N["no argument — today's image"]
    style N fill:#2d6a4f,stroke:#1b4332,color:#fff
```

`COPY providers/*.sh` is a glob, not a bare directory COPY, because Apple
container 1.2.2's builder silently materialises `COPY providers
/tmp/providers` (and the trailing-slash form) as an empty directory; the glob
copies the fragments correctly on every runtime.

## Rust toolchain

The standalone rust-lang distribution is installed into `/usr/local` rather
than via rustup, so there is no per-user toolchain directory and nothing to
update at run time. The combined `rust-<version>` package carries only
rustc/cargo/rust-std (rust-docs is dropped to keep the layer smaller);
rustfmt and clippy are separate component packages, each with its own pinned
checksum. Since Issue #1594 that install lives in
`container/toolchains/rust.sh`, which reads the version and all six checksums
from `container/tools.json`. `QUALITY_SKIP_RUST_UPDATE=1` stops
private-repo-9's gate running `rustup update stable` — the image owns its
toolchain. When this pin falls behind the `rust-version` of a monitored
crate's own workspace package, the milestone merge and resolution gates name
the gap — installed versus required rustc, the packages that demand the newer
one, and `container/tools.json` as the pin to raise — rather than sending the
failure to the agent rung for a repair round it can never win (Issue #3255).
A refusal naming only dependencies is fixable in `Cargo.lock`, so it is still
offered a repair round.

## semgrep

The gate's SAST stage (`worker/deno/lib/semgrep_check.ts`) runs the same
`p/default` ruleset the blocking `semgrep.yml` PR check runs, over the branch's
changed files. Until Issue #650 the image shipped no `semgrep` and no container
runtime to run the CI image with, so on a fleet run that stage reported
`SKIPPED` — loudly, and `--strict` promoted it to `FAILED`, but agents still met
SAST findings only after a red PR.

Because the image bakes semgrep in, a fleet run that finds no semgrep is an
image fault: inside the image (detected by the container stamp) the stage
reports `FAILED`, named as a missing tool so the run is treated as a host fault
rather than blamed on the issue (Issue #3726). Rebuild the image to fix it. An
unreachable rule registry or an over-deadline scan stays `SKIPPED` there, so a
third-party outage or an oversized scan does not fail every fleet run; the
blocking `semgrep.yml` remains the backstop.

`SEMGREP_VERSION` is not a free choice: it must equal `SEMGREP_IMAGE_TAG` in
`worker/deno/lib/pinned_actions.ts`, the `semgrep/semgrep` image `semgrep.yml`
runs, because that is what makes a local pass predict a CI pass — the gate
compares the two itself and names any drift in its output, and
`container_manifest_test.ts` fails the quality gate when they diverge.

Semgrep's CLI is a Python application with no standalone binary release, so the
install is not the usual "download one checksum-verified binary":

- The wheel goes into its own virtualenv at `/opt/semgrep`, with
  `/usr/local/bin/semgrep` a symlink onto it. The base image's system
  interpreter is PEP 668 *externally managed*, and a virtualenv keeps
  semgrep's ~30 dependencies out of it entirely.
- `pip` is a pinned artefact in its own right (`tools` in
  `container/tools.json`): the base ships no `ensurepip`, so the installer is
  downloaded as a checksum-verified wheel and run straight from that file as a
  zipapp. Nothing installs pip *into* the image.
- Both wheels are fetched by **pinned URL with `curl`**, like every other
  artefact in the file, and the committed `amd64` / `arm64` digest is verified
  **before** anything is installed — the wheels differ per architecture because
  each bundles its own `semgrep-core`. Until Issue #1016 the semgrep wheel was
  the one download the build asked a *resolver* for (`pip download`), and so
  the one outside the shared `CURL_RETRY` policy: a build on 2026-09-04 dropped
  its connection halfway through the 72 MB body and recovered on pip's own
  resume, with a warning as the only evidence it had happened. The URL embeds
  the wheel's compatibility-tag string, which `files.pythonhosted.org` also
  uses as its path segment, so that string is bumped with `SEMGREP_VERSION`; a
  stale one 404s the fetch rather than installing the wrong bytes, and the
  `sha256sum -c -` is what makes fetching by URL safe. Only semgrep's
  dependency wheels come from the index unverified, the same residual risk
  `playwright-core install --with-deps` carries for its apt set.
- The step ends by asserting `semgrep --version` reports `SEMGREP_VERSION`, so
  a drifted or half-installed toolchain fails the build rather than the first
  gate run. `SEMGREP_ENABLE_VERSION_CHECK=0` keeps an unattended container from
  making an upgrade-check round trip on every invocation.

**Image-size cost: about 350 MB**, ~260 MB of which is the `semgrep-core`
binary the wheel bundles. That is the largest single toolchain in the image and
it was a deliberate trade: the alternative is every fleet agent discovering
`p/default` findings in CI instead of before the push. The stage scans changed
files only, so the run-time cost stays small even though the install is large.

`codespell` follows the same venv pattern for the same reason (Issue #1595): a
pure-Python console script with no standalone binary, so
`container/toolchains/codespell.sh` fetches the pinned `pip` and the pinned
`py3-none-any` wheel by `files.pythonhosted.org` URL, verifies both digests,
installs into `/opt/codespell` off the externally-managed system interpreter
and symlinks `/usr/local/bin/codespell`. Two differences: one `noarch` digest
covers both architectures (nothing compiled is bundled), and the install is
`--no-deps`, because codespell 2.4.3 declares no required runtime dependencies
— so unlike semgrep it leaves no unverified wheel coming from the index. Its
cost is a few megabytes rather than 350.

`uv` 0.14.0 (with `uvx`) is baked in for the Deno migration's phase 0: the
plan moves the fleet's small scripts off Deno and bash onto Python, run with
uv. `container/toolchains/uv.sh` fetches uv's official release wheel for the
build architecture from `files.pythonhosted.org`, verifies it against the
per-architecture digest in `container/tools.json`, unzips only
`uv-<version>.data/scripts/uv` and `uvx` and installs both into
`/usr/local/bin`, with no pip and no venv.

`pyyaml` is the one wheel that is **not** installed into a venv (Issue #1628).
Its consumer is the image's own interpreter — NEAT-AI-core's BATS suites parse
workflow YAML with `python3 -c "import yaml"`, and 31 of them failed here with
`ModuleNotFoundError` once bats-core made those suites execute — so a
`/opt/<tool>` virtualenv would never satisfy it.
`container/toolchains/pyyaml.sh` fetches the pinned `pip` and the pinned
wheel, verifies both digests, then installs with `pip --target` into the
directory `sysconfig.get_path("purelib")` reports: the interpreter's own admin
install location, already on its `sys.path`. `--target` is also what keeps the
PEP 668 externally-managed environment untouched — the wheel lands beside it,
not in it — and virtualenvs created later do not inherit that directory, so
nothing here shadows semgrep's or codespell's pinned dependencies. PyYAML
bundles a C extension, so the digest is per-architecture and the wheel name
carries the `cp<major><minor>` interpreter tag; the fragment derives that tag
and the target directory from the running `python3`, so a base-image
interpreter bump 404s the fetch rather than installing bytes the manifest
never pinned. Its cost is under a megabyte.

## The worker's Rust binary

`container/vibecoder` is the crate the worker's own logic moves into as it
leaves Deno. The Containerfile's `vibecoder-build` stage compiles it with the
image's pinned Rust, and the final image receives only
`/usr/local/bin/vibecoder`. Nothing is compiled inside a running container.

```mermaid
flowchart LR
    T["toolchains stage<br/>pinned Rust"] --> B["vibecoder-build stage<br/>cargo build --locked --offline"]
    S["container/vibecoder"] --> B
    T --> F["final image"]
    B -->|binary only| F
    W["worker/deno/lib/vibecoder_binary.ts"] -->|subprocess| F
```

- Every file of the crate is listed in `CONTAINER_IMAGE_INPUTS`, so a change to
  the Rust moves the image tag and each host rebuilds at its next launch. The
  stage sits near the end, so that rebuild reuses the layers above it.
- `COPY` names globs (`src/*.rs`), because Apple container materialises a
  directory source as empty. A crate with nested modules needs a line per
  directory.
- The crate has no dependencies, which is why the build can be `--offline`.

See [Adding a Rust Subcommand](EXTENDING.md#-adding-a-rust-subcommand).

## Playwright + headless Chromium

The worker captures PR evidence through the Playwright MCP server, and a
contained worker has no host browser or desktop session to borrow, so
Chromium is installed at build time into `PLAYWRIGHT_BROWSERS_PATH` — nothing
downloads a browser at container start or mid-run. `PLAYWRIGHT_VERSION` and
`PLAYWRIGHT_INSTALLER_VERSION` select stable Playwright 1.66.1, whose browser
is Chromium 161.0.8219.4, revision 1260. MCP 0.0.88 keeps its exact alpha
driver dependencies; `playwright_mcp_launcher.ts` probes the selected binary
and passes `--executable-path` explicitly. Its driver-default revision 1259
is not installed. Pins live in `worker/deno/setup/playwright_bundle.ts` and
the manifest; the manifest validator rejects an unverified combination.
`install chromium` resolves to three artefacts, not one
(Issues #274, #3256): the Chromium zip, the chromium-headless-shell
zip — the binary a default `chromium.launch()` with no
`executablePath` actually uses, as in
`container-build.yml`'s "Capture a screenshot with headless Chromium
inside the image" step — and ffmpeg, which Playwright installs with every
browser, so `--no-shell` would not remove it. Both architectures now use
Chrome for Testing archives for Chromium and headless shell, with the
platform-specific `chrome-linux64` / `chrome-linux-arm64` and
`chrome-headless-shell-*` layouts. Each zip is downloaded,
SHA-256 verified against `chromium_*`, `headless_shell_*` and `ffmpeg_*`
in `container/tools.json`, and extracted into `chromium-<revision>`,
`chromium_headless_shell-<revision>` and `ffmpeg-<revision>` respectively
*before* `playwright-core install --with-deps chromium` runs, so the
installer sees `INSTALLATION_COMPLETE` for each and downloads none of
them. `--with-deps` still apt-installs the system-library and font set
Playwright itself declares. Those Debian packages stay unpinned:
the list is large, security updates move the versions, and pinning them
would break the next point release. Residual risk is Debian's signed apt
repos on the digest-pinned trixie base. Because Playwright only warns when
it does not recognise a distribution, the build then launches the browser
and renders a page: a missing library fails the build rather than the first
screenshot.

The image also exports `CHROMIUM_PATH=/usr/local/bin/chromium`, a symlink to
the baked Chrome binary under `PLAYWRIGHT_BROWSERS_PATH` (Issue #3250):
`chromium-<revision>`'s executable sits at a version-specific path, nothing
else puts it on `PATH`, and agents' e2e scripts resolve the browser with
`executablePath: Deno.env.get("CHROMIUM_PATH")` — without the symlink that
call resolves to nothing. The Containerfile's own build-time smoke test and
the `container-build.yml` "Verify the baked Playwright and headless
Chromium" step both launch Chromium through
`executablePath: process.env.CHROMIUM_PATH`, so a dangling or unset
`CHROMIUM_PATH` fails the build or CI rather than the first e2e run. The gate
is `findBrowserInstallViolations` in `worker/deno/lib/container_manifest.ts`,
which fails when the `Containerfile` never sets `ENV CHROMIUM_PATH`, never
links it to a baked binary, or never proves the link by launching through it;
`findChromiumPathVerifyViolations` in the same module separately fails when
the workflow's verify step drops any of its three CHROMIUM_PATH checks.

## Pre-warmed Deno cache

The MCP server is launched through the verifying wrapper, which forwards
`deno run --no-config --no-lock npm:@playwright/mcp@<pin>` — the two flags stop it from reading or writing
the product checkout's `deno.json` / `deno.lock` (Issue #3020) — and Deno
resolves that package, with its own copy of `playwright-core`, into the
*Deno* npm cache, not the global npm install above. Left alone,
that meant a mid-run download from npm on every fresh workspace volume (or
after the cache guard wiped it), and a registry blip broke screenshots for
the run. The image therefore carries a pre-warmed Deno cache at
`VIBE_DENO_SEED_DIR` (`/opt/deno-seed`): the build runs `deno cache` for
`container/deno-seed/seed.ts` against `container/deno-seed/deno.json` and
its lockfile — `@playwright/mcp` at `PLAYWRIGHT_MCP_VERSION`, the independent
stable installer/core, and the worker's own JSR dependencies at the versions `worker/deno/deno.lock` pins —
fails if the lock would change (every tarball's integrity is pinned), and
proves the result with `deno run --cached-only`. At container start the
entrypoint copies missing package files from the seed without overwriting
existing payloads, so a cold cache needs no npm or jsr.io round trip.
Seeded npm `registry.json` files are mutable version indexes: the entrypoint
refreshes changed indexes atomically from the current image, so a previous
release's metadata cannot hide an installed MCP version from `--cached-only`.
Metadata for packages outside the image seed is preserved.
The list of missing files it builds for that copy is a private
temporary file under `${DENO_DIR}/.seed-tmp` — a 0700 directory on the
durable volume, never world-writable `/tmp` — and when no such file can be
created safely the seed step warns and startup continues unseeded rather
than writing through whatever is at the path (Issue #1522).
`worker/deno/tests/container_manifest_test.ts` fails the gate
when the seed's pins drift from `screenshot.ts`, the Containerfile ARG or
the worker lock, and Container Build drives the MCP server from the seed
with `--network none`.

For a baked browser, the generated verifier and MCP commands also pass
`--cached-only`: an incomplete module cache fails rather than downloading a
dependency at run time. Host setup keeps its existing dependency resolution.

The three files under `container/deno-seed/` contribute to the container image
identity. The dependency-audit workflow's Deno module caches separately use
`deno-browser-v2`, the runner OS and architecture, and a hash of both the worker
and seed lockfiles, with no restore keys. Changing the seed lockfile invalidates
both workflow caches and the image tag. The dependency-audit workflow validator
checks both scheduled jobs for the exact key, a single module cache and absence
of restore keys; its tests exercise parsed YAML and stale-key refusals.
Archive hashes, upstream fix ancestry and native execution status are recorded
in [the issue 6046 evidence](security/chromium-6046-provenance.md). Both native
image jobs run the shared `.github/scripts/browser-security-smoke.sh` probe
with networking disabled. It checks the effective browser version, default
headless shell, MCP navigation/PNG output, and selection with stale caches.
It also starts with previous-release MCP metadata, applies production
entrypoint seeding, launches the generated MCP command offline, and confirms
that a genuinely missing dependency is refused. `checkBrowserSecurityWorkflow`
requires this probe in both image jobs. Changes to the launcher, bundle,
compatibility/preload modules or either smoke script trigger the image build
and native probes through `detect-image-changes.sh`. `checkRetiredToolsWorkflow`
likewise requires the retired-tools absence probe, `.github/scripts/retired-tools-absent.sh`,
in both image jobs, with every entry of `RETIRED_CONTAINER_TOOLS` named as an argument.

## Deployer-supplied build-time tools

A deployment whose monitored repositories need a toolchain the fleet image
does not carry declares it in
`.config.json` as `container_tools`. The build takes that validated array as
the `VIBE_CONTAINER_TOOLS` build argument, writes it to a spec file and runs
`container/install-tools.sh` over it, which downloads, SHA-256 verifies and
extracts each entry under `/opt/vibe-tools/<id>`. The whole set is validated
before anything is downloaded, and any fault — a bad id, a missing digest for
the build architecture, an unsupported archive extension, a checksum mismatch
— aborts the build naming the tool, rather than producing an image that
silently lacks it. The spec shape, a worked example and the
checksum rules a deployer needs are in
[Container Image](CONTAINER.md#deployer-supplied-build-time-tools).

```mermaid
flowchart LR
    C[".config.json<br/>container_tools"] --> A["ARG VIBE_CONTAINER_TOOLS"]
    A --> S["spec file"]
    S --> I["container/install-tools.sh"]
    I --> P["/opt/vibe-tools/&lt;id&gt;"]
    A -->|empty: the fleet default| N["no-op — today's image"]
    style N fill:#2d6a4f,stroke:#1b4332,color:#fff
```

The block is **one fixed-size step whatever the tool count** — the script
loops over the spec, so no tool adds a `RUN` and nothing pushes the
Containerfile towards Apple `container`'s cap. An absent or empty argument
writes an empty spec, runs nothing and leaves nothing behind, so a deployment
that selects no extra tools pays nothing.

The selection is part of the image's **identity**, not just its build: the tag
`container-image-hash` prints mixes in a canonical serialisation of the
validated spec (see
[Image identity](CONTAINER.md#image-identity--the-tag-is-the-definitions-hash)),
so a host that selects extra tools cannot be satisfied by another host's
cached tools-free image.

These archives are deliberately *not* in `container/tools.json`: they are the
deployment's, pinned by the digests it declared, not the fleet's. That is the
single allowance in the parity gate — `findContainerfileViolations` reports
any *other* build step that downloads without verifying a checksum in the same
step, and reports this one too if the spec comes from anywhere but
`${VIBE_CONTAINER_TOOLS}`, if the argument defaults to a non-empty selection,
or if the argument is declared and never acted on. `install-tools.sh` is part
of the hashed definition, so editing it changes the image tag.

## The deployment's private layer — a second build

A deployment that declares `container_extension` in `.config.json` gets **two**
builds rather than one: this image exactly as every host builds it, tagged
`vibe-coder:<baseHash>`, and then the operator's own Containerfile built on top
of it as `vibe-coder:<extensionHash>` — the tag the container actually runs.
The layer is handed the base as `--build-arg VIBE_BASE_IMAGE`, its build
context is the operator's extension directory alone, and a Containerfile that
does not derive `FROM ${VIBE_BASE_IMAGE}` is refused before either build runs,
so "layered on the standard image" is a guarantee rather than a comment. A
failed first build never reaches the second, and either failure aborts the
launch.

The layer changes what the image *contains*, never what the container may
*reach*: no host path is mounted into the build, no port is published, and the
run arguments are the same contained set. The extension directory's contents
are hashed into `<extensionHash>`, so changing any file under it rebuilds and
changing nothing does not. The operator's manual, with a worked example, is
[Container Extension](CONTAINER-EXTENSION.md).

```mermaid
flowchart LR
    B1["🐳 vibe-coder:&lt;baseHash&gt;<br/>this image"] -->|"--build-arg VIBE_BASE_IMAGE"| B2["🐳 vibe-coder:&lt;extensionHash&gt;<br/>the deployment's layer"]
    X["📁 container_extension<br/>directory"] --> B2
    B2 --> R["🚀 the container runs this tag"]
    style B2 fill:#2d6a4f,stroke:#1b4332,color:#fff
    style R fill:#2d6a4f,stroke:#1b4332,color:#fff
```

## Built from a comment-stripped copy

Apple `container` rejects a Dockerfile over 16,384 bytes (apple/container),
and `container/Containerfile` is mostly the comments that make its pins
reviewable. So nothing builds from the committed file directly: the launch
plan (`container-launch-plan`) writes a comment-stripped copy beside its plan
file and points `--file` at it (the build context stays `container/`), and
Container Build does the same through `mod.ts strip-containerfile`. The
strip removes comment lines and blank lines only — the Dockerfile parser
discards both itself, continuations included, so the build is byte-for-byte
the same recipe — and keeps `# syntax=`/`# escape=` directives at the top.
`tests/containerfile_strip_test.ts` caps the *stripped* text at 14,750 bytes;
the readable file may grow.

The real limit is lower than 16,384 bytes. The CLI sends the file
JSON-escaped, in one request with the build arguments, and drops a request
that is too large with only `Error: unavailable: "Stream unexpectedly
closed."`. A host that enables more than one agent provider passes an
`AGENT_PROVIDERS` build argument, so it fails first: at 15,000 stripped bytes
GRQ-23 (`claude,deepseek`) could not build while single-provider hosts still
could. The test also checks the escaped file plus the widest provider list
against that measured limit, and `container-build-heal` names the dropped
request instead of retrying it.
