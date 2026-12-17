## Summary

The milestone gates' cargo commands can now fetch a private same-owner git
dependency that `Cargo.lock` pins. Before a cargo command,
`runRepositoryCommand` has the worker fetch each locked revision into a bare
mirror under the clone's `.git/vibe/cargo-git-mirrors/`. The command then
reaches the mirror through `GIT_CONFIG_*` URL rewrites, so no token reaches the
repository's code. Closes #5994.

## Spec

### Intent and Rationale

- The host log for the refused merge (GRQ-AutoTraderBackTesting,
  `milestone/636-src-replay-margin-shocks-replay`) shows why the gate kept
  refusing. `cargo check --workspace --all-targets --locked` exited 101 with
  `fatal: could not read Username for 'https://github.com': No such device or address`
  and then
  `unable to update https://github.com/stSoftwareAU/GRQ-AutoTrader?rev=91e3c2fc…`.
  The default branch had moved the private `grq-broker` git dependency to a
  revision the isolated account's cargo cache lacked. The gate's spawn carries
  no GitHub credential (Issues #572, #4659), so no resolution could ever verify.
- Handing the gate a GitHub token was ruled out: repository build scripts run
  inside the command. Instead, the worker's own git does a data-only fetch, and
  the command reads from a local mirror that holds only those revisions.

### Essential Design Decisions

- Only `git+https://github.com/<owner>/<repo>…#<40-hex>` lock sources whose
  owner is the checkout's `origin` owner are mirrored (as Issue #5704 limits the
  babysitter's token). Owner and repo names are allow-listed and `.`/`..` are
  refused, so no lock text can steer a mirror path out of
  `.git/vibe/cargo-git-mirrors/`.
- Mirror git calls use `--git-dir=<mirror>`, so a non-repository directory at
  the mirror path is never answered by the clone's own `.git`.
- Fail loud. A revision the worker cannot fetch gets no rewrite, so cargo fails
  as before, and the fetch's first stderr line (credentials redacted) is
  appended to the failed command's stderr. A mirror step that throws stops the
  command with `could not prepare the cargo git dependency mirrors`.
- `gitSafeDirectoryEnv(cwd, extra)` appends the mirror entries after the
  checkout's `safe.directory`. With no mirrors, the env and argv are exactly as
  before. Nothing is deleted or replaced: a mirror is only created or fetched
  into.
- `runRepositoryCommand` keeps only the mirror entries whose key and value
  `CARRIED_ENV_VALUE` accepts, as `gitSafeDirectoryEnv` already does for the
  root entry, so `carryEnvThroughSudo` never throws on an odd path. A checkout
  whose path holds a space gets no mirror entries and no
  `CARGO_NET_GIT_FETCH_WITH_CLI`; cargo is still spawned and fetches as it did
  before this change. Each dropped entry is named on a failed run's stderr.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@6a216fce4ae5 — since
  2026-12-16T22:31:14Z (issue opened) — NOT verified:
  `milestone_resolution_gate.ts` is named without a directory. Classification:
  **actionable**. I ran
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-16T22:31:14Z&path=…"`
  for `worker/deno/lib/milestone_resolution_gate.ts` and `INTENT.md`; it listed
  no commits for either.
- The verdict comes from `~/logs/worker-20261217-130529.log.gz` on this host
  (13:27:18Z). The same `cargo check … failed (exit 101)` refusal is logged at
  22:19Z on 16 December and at 04:55Z, 08:15Z and 13:27Z on 17 December.
- With git 2.47.3, a local upload-pack serves a rewritten
  `fetch https://github.com/<o>/<r> +<sha>:refs/commit/<sha>` from a mirror that
  holds `refs/commit/<sha>`, and refuses an unheld SHA with "not our ref".

## Evidence

Backend only. The tests below cover it.

```mermaid
sequenceDiagram
    participant G as gate (worker)
    participant M as .git/vibe/cargo-git-mirrors
    participant C as cargo (isolated account)
    G->>G: read Cargo.lock git sources, origin owner
    G->>M: git --git-dir=<mirror> fetch github.com/<o>/<r> +<rev> (worker credentials)
    G->>C: cargo … with GIT_CONFIG url.file://<mirror>.insteadOf=<url>, safe.directory
    C->>M: git fetch <url> +<rev> (rewritten, no token)
```

## Reproduction

- **symptom** —
  `cargo check --workspace --all-targets --locked … failed (exit 101)` with
  `could not read Username for 'https://github.com'`, refusing the same
  resolution every cycle
- **status** — `partial` — reason: the real cargo binary and the isolated
  `agent` account were not run. The tests prove the rewrite with real git: a
  fetch of `https://github.com/stSoftwareAU/Dep` at the locked SHA is served
  from the mirror with no network. They also prove that `runRepositoryCommand`
  hands a cargo command those entries. Before the wiring, 3 of the new
  `untrusted_gate_spawn_test.ts` tests failed.
- **regression test** —
  `worker/deno/tests/cargo_git_dependency_mirror_5994_test.ts::prepareCargoGitMirrors - mirrors the locked revision and the rewrite reaches it (Issue #5994)`

## Test Plan

- Added `worker/deno/tests/cargo_git_dependency_mirror_5994_test.ts` (9 tests,
  real git, `file://` fetch base). It covers:
  - the real-shaped GRQ lock line;
  - skipped sources: another owner, a registry, a short revision, `..`;
  - case-insensitive owner matching and `.git` suffix stripping;
  - the mirror and rewrite end to end, with no second fetch once held;
  - a failed fetch named in `failures` with git's cause line;
  - credential redaction;
  - no `Cargo.lock` means no git runs;
  - no mirror for another owner's source;
  - a plain directory at the mirror path. This test was red with `git -C`, and
    the clone's repository answered for the mirror.
- `worker/deno/tests/untrusted_gate_spawn_test.ts`: 5 tests. A dropped cargo
  command gets the rewrite and `CARGO_NET_GIT_FETCH_WITH_CLI` with no token; a
  non-cargo command returns its own stdout, exit code and stderr and its
  spawned environment carries no `GIT_CONFIG_*` or
  `CARGO_NET_GIT_FETCH_WITH_CLI`; a throwing mirror step returns
  `ok: false` with its message; mirror failures reach a failed run's stderr; a
  sudo-dropped cargo command in a checkout whose path holds a space, given a
  non-empty mirror result, is still spawned with no `GIT_CONFIG_*` or
  `CARGO_NET_GIT_FETCH_WITH_CLI`, and the dropped entries are named on its
  stderr. That last test was red before the `CARRIED_ENV_VALUE` filter
  (`refusing to carry GIT_CONFIG_KEY_0 through sudo`).
- `worker/deno/tests/quality_gate_phase_test.ts`: `gitSafeDirectoryEnv` extra
  entries follow the root entry in order. Existing tests are unchanged and still
  pass, so the no-mirror env is as before.
- Targeted run of the new and edited test files plus every
  `milestone_merge_gate*` and `*resolution_gate*` test file: 269 passed and 99
  passed (serial), 0 failed. The executor's later run of the mirror file plus
  `untrusted_gate_spawn_test.ts` (after the `--git-dir` fix): 60 passed. After
  the `CARRIED_ENV_VALUE` filter, `untrusted_gate_spawn_test.ts`,
  `cargo_git_dependency_mirror_5994_test.ts` and `quality_gate_phase_test.ts`:
  164 passed, 0 failed.
- `./quality.sh < /dev/null` on `29065afc6` (before the filter; the worker
  re-runs the gate on the head): `Result: PASSED (with skipped
  checks)`. The
  skipped checks were config integration and checkov.

Not checked: a real cargo run as the isolated account against a private
dependency. A mirror under `.git/vibe/` relies on the isolated account being
able to read the clone's `.git`, as its `safe.directory` use already does.
Independent reviewers were not dispatched, because the issue states no
acceptance criteria.
