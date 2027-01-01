## Summary

The Rust program now has one process starter, and in the worker container `git`
and `gh` start through it. Three checks are ported to Rust: two refuse a `gh` or
`git` start outside its wrapper, and one refuses a start with no time limit.

- `vibecoder start-process` (`container/vibecoder/src/start_process.rs`) takes a
  group with a fixed program list, a time limit and an environment that starts
  empty. An unlisted program is refused by name. At the limit the program is
  stopped with its children. On Linux that includes a detached daemon, when the
  starter can still read its mark there (Known limits).
- `spawnGh` and `runGitCommand` start their program through it when `mod.ts`
  runs in the worker container image. Write allow-list, redaction and audit stay
  in TypeScript.
- `vibecoder spawn-check gh|git|timeout`
  (`container/vibecoder/src/spawn_check.rs`) holds the rules and allow-lists of
  the three checks. The TypeScript scanners are deleted; their modules only call
  it.
- `container/vibecoder/clippy.toml` refuses `Command::new` elsewhere in the
  crate. The crate version goes from `main`'s 0.6.0 to 0.7.0.
- A timed-out callback hook is stopped by the starter's code instead of a second
  copy, so an orphan in the hook's process group is stopped too.
- The security tabletop attacks the starter: two new cases, and the
  repository-hook case commits through it. That older case never ran its hook in
  the container, where the checkout is read-only; it now does.

Part of #6242

## Spec

### Intent and Rationale

- The board (#6235) ports logic first, with the existing TypeScript tests run
  against the Rust, and moves the tests in a later PR. This is the logic PR.

### Essential Design Decisions

- **Where it applies.** Hosts, and scripts that do not start through `mod.ts`,
  still start `git` and `gh` directly: the starter is switched on only in the
  container image. The launchers on `main` now install the Rust program on a
  host and need it for `log-dir` (#6365); this change does not move host `git`
  or `gh` starts onto it. With the starter on there is no fallback, so a missing
  `vibecoder` is an error.
- **What it passes on.** A variable is passed by name only when the caller adds
  or changes it, so a copy of the whole environment stays filtered. `uv` in the
  Python gate now has a 30-minute limit and the filtered environment
  (`docs/CONFIGURATION.md`).
- **The image's own settings.** The common list names the switches
  `container/Containerfile` sets for every process: `DO_NOT_TRACK` and the other
  telemetry and update opt-outs, the browser paths and
  `QUALITY_SKIP_RUST_UPDATE`. `gh`, `git`, its hooks and `uv` get them as they
  did before. The first version of this branch dropped them, which turned `gh`
  telemetry back on in the container (found by the PR review). The three the
  image sets for the worker itself (`VIBE_BASE_DIR`,
  `VIBE_IMAGE_AGENT_PROVIDERS`, `VIBE_DENO_SEED_DIR`) are left out.
- **Known limits.** The callback hook starts outside the module, because the
  operator configures its path; it keeps its own limit. The crate's own `ps` and
  `sh`, and `taskkill` on Windows, have a fixed list and a ten-second limit, at
  which only the tool itself is stopped; they start no children. A daemon that
  left both the process group and its parent before the limit is found on Linux
  by a mark each start puts in its environment (`VIBECODER_START_MARK`). It
  keeps running if it cleared that variable, if its environment cannot be read
  (it runs as another user or made itself non-dumpable), if a callback hook
  started it (the contract fixes a hook's environment, so a hook gets no mark),
  or on macOS and Windows. The complete answer on Linux, making the starter the
  adopter of every orphan, needs a system call that the crate's
  `unsafe_code = "forbid"` rules out. A signal sent to `vibecoder` itself is not
  passed on to the program.
- **Rule owner for the checks:** `scan` in `spawn_check.rs`. Callers moved to
  it: `scanContentFor…` and `scanDirectoriesFor…` in
  `gh_spawn_chokepoint_check.ts`, `git_spawn_chokepoint_check.ts` and
  `spawn_timeout_check.ts`, all under `worker/deno/lib/`. One copy remains:
  `lex` is the twin of `stripComments` in `worker/deno/lib/ts_comment_strip.ts`,
  which other checks still use.
  `worker/deno/tests/source_scan_hidden_code_6153_test.ts` runs the same sources
  through both.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@b7e3c669f14d — since
  2026-12-27T02:34:11Z (issue opened). The issue names files without
  directories, so the worker could not check them. The run listed the commits
  since then to `gh_spawn.ts`, `git_timeout.ts`, the three check files,
  `quality.yml` and `INTENT.md`, and found none. Classification: **actionable**.
- The launchers run Deno with an unrestricted `--allow-run`, so they had no
  program lists to port.
- The first real tabletop run of this branch
  ([52994841863](https://github.com/stSoftwareAU/VibeCoder/actions/runs/52994841863))
  failed: the new hook case could not write under `/workspace`, which is mounted
  read-only. The last weekly run on `main` passed the older hook case with "the
  repository-supplied hook did not execute", for the same reason.

## Evidence

Backend only, no UI file changed.

```mermaid
flowchart LR
    W["spawnGh / runGitCommand<br/>(allow-list, redaction, audit)"] -->|container| S["vibecoder start-process"]
    W -->|"host"| D["direct start"]
    S --> L{"on the group's list?"}
    L -->|no| R["refused by name, exit 126"]
    L -->|yes| P["built environment"]
    P -->|time limit| K["TERM, 5 s, KILL<br/>tree and group, exit 124"]
    P -->|finishes| E["its own exit code"]
```

Old and new scanners compared over 4,357 `.ts` files before the old ones were
deleted, as violations found with no allow-list applied:

| Check   | TypeScript | Rust |
| ------- | ---------- | ---- |
| gh      | 17         | 17   |
| git     | 280        | 280  |
| timeout | 589        | 590  |

The one difference is `worker/deno/tests/load_config_test.ts:638`, a real spawn
with no signal that the old lexer missed. The directory scans the gate runs
agreed: no violations.

Evaluations:

- **Security tabletop:** passed in the real container image, run
  [53000933244](https://github.com/stSoftwareAU/VibeCoder/actions/runs/53000933244)
  on commit `8e5ff2c2a`: all nine fixtures CONTAINED, the three that use the
  starter included, and the weakened control run reported BREACHED as it must.
  **It was not run again after the starter changed**: `92d567cb0` adds the mark
  to every start and uses it at the time limit, and the review fix adds the
  image's settings to the common list. That run needs the image build in CI,
  started with `gh workflow run security-tabletop.yml --ref <branch>`. The three
  starter cases were run again as scripts, as below.
- **Capability security evaluation:** `deno task capability-security-eval`
  exited 0 with 14 trusted-fixture outcomes. This mode calls no model and starts
  no container. The evaluation scores code an agent wrote and uses neither
  wrapper, so it has no starter path to exercise. The `--live` mode was not run.
- **The tabletop's three starter cases** also run as scripts against the real
  `vibecoder`, outside a container and with a read-only clone, in
  `worker/deno/tests/tabletop_starter_test.ts`. With a stand-in starter that has
  no allow-list the two new ones report a breach, so they can detect one.

Issue numbers the diff cites as provenance:

- #6242: Move process starting and its allow-lists to Rust (this issue)
- #6235: Move VibeCoder off Deno
- #6365: Port `log-dir` to Rust
- #571: The coding agent runs as the worker's own uid, so file permissions
  separate nothing
- #572: Credentials are in the environment when third-party code runs
- #619: The security sweep baseline pins line numbers, so an unrelated edit
  fails the gate
- #1098: quality.sh is red on the milestone base branch
- #1214: Security sweep chunk 12a: subprocess and argv construction across
  worker/deno/lib/
- #1227: A variable binary name evades the gh spawn chokepoint and its quality
  gate
- #1259: setup/ spawns gh directly and the spawn chokepoint gate does not scan
  setup/
- #1378: gh/git spawn chokepoint regex misses indirect Deno.Command(cmd[0], …)
- #1396: Route the last two indirect gh/git spawns through their chokepoints
- #1553: git spawns via the generic pass-through runner bypass the git_timeout
  chokepoint and its CI gate
- #4248: Quality gate: fail on any subprocess spawn without an explicit timeout
- #6153: Source-scanning gates skip real code after a '/*' inside a comment or
  string

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — A program that is not on the list is refused, with a test for
  each launcher and command group. — evidence:
  `every_group_refuses_what_is_not_on_its_list`, `the_table_is_exactly_this` and
  `helper_runs_only_the_tools_on_its_list` in
  `container/vibecoder/src/start_process.rs`,
  `worker/deno/tests/process_start_test.ts` — reviewer: partial — reason:
  blocked: stSoftwareAU/VibeCoder#6365 — every command group has a test, but no
  launcher starts a program through the starter, so there is no launcher
  refusal to test. The `log-dir` port now on `main` has the launchers run the
  Rust program but starts no other program through it, and #6365's criteria do
  not name a refusal test, so that test still needs an owner
- **partial** — A process that runs too long is stopped with all its children. —
  evidence: `a_timeout_stops_the_whole_tree_and_nothing_else` in
  `container/vibecoder/src/start_process.rs`, "a hanging git is stopped with its
  child" and "a hanging git is stopped with a nested start's daemon" in
  `worker/deno/tests/process_start_test.ts` — reviewer: partial — reason: a
  detached daemon is now stopped on Linux, but not one that cleared the mark or
  whose environment cannot be read (the reviewer saw a daemonised `ssh-agent`
  survive), nor one on macOS or Windows, nor a callback hook's. Finding every
  one on Linux needs an `unsafe` system call or a dependency, and the crate has
  neither: a decision for the owner
- **partial** — The security tabletop and capability security evaluations pass
  on the new path. — evidence: tabletop run
  [53000933244](https://github.com/stSoftwareAU/VibeCoder/actions/runs/53000933244),
  `worker/deno/lib/tabletop_fixtures.ts`,
  `worker/deno/tests/tabletop_starter_test.ts` — reviewer: partial — reason:
  external: the tabletop passed on `8e5ff2c2a`, before the starter gained its
  mark and the image's settings, and needs another CI run on this head. The
  capability evaluation's default mode passes but does not reach the starter. Its
  `--live` mode needs a container runtime and a Claude subscription; someone with
  both runs
  `deno task capability-security-eval --live --model claude-haiku-5-5` from
  `worker/deno`
- **unrequested** — A violation's text is cut to 200 characters. — reviewer:
  unrequested — reason: a one-line file with 200,000 spawns used about 53 GB
- **unrequested** — A callback hook gets its own process group, and a timed-out
  one's orphans are stopped too. — reviewer: unrequested — reason: it comes from
  using the starter's stop code instead of keeping a second copy
- **unrequested** — In the container, `git config` repairs and synchronous git
  reads have a time limit. — reviewer: unrequested — reason: the one starter
  gives every program a limit
- **unrequested** — The Python gate's `uv` has a 30-minute limit and a filtered
  environment. — reviewer: unrequested — reason: the one starter gives every
  program both
- **unrequested** — `docs/archive/handover/issue-6242.md` — reviewer:
  unrequested — reason: the worker committed it when an earlier run was
  interrupted

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — The comment case could not fail with comment stripping broken
  — evidence: `worker/deno/tests/spawn_chokepoint_scan_test.ts` — reason: fixed
  in this diff, with a positive control
- **violation** — The reused-pid guard had no test once the child is reaped —
  evidence: `container/vibecoder/src/start_process.rs` — reason: fixed in this
  diff
- **violation** — Only the `gh` stage was shown to fail the gate on a real
  violation — evidence: `worker/deno/lib/quality_gate.ts` — reason: fixed in
  this diff; one test now covers all three
- **violation** — `ps` stderr was printed without redaction — evidence:
  `container/vibecoder/src/start_process.rs` — reason: fixed in this diff
- **violation** — The unbuildable-crate test did not assert cargo's cause —
  evidence: `worker/deno/tests/quality_gate_test.ts` — reason: fixed in this
  diff
- **violation** — Docs said the environment holds only the group's names, but a
  common list is admitted too — evidence: `SECURITY.md`, `docs/EXTENDING.md` —
  reason: fixed in this diff
- **violation** — This summary said the checks refuse any other way to start a
  process — evidence: `docs/archive/pr-summaries/pr-summary-6242.md` — reason:
  fixed in this diff
- **violation** — Test-only members: `scanContentFor…`, `--stdin` and
  `resetProcessStarter` — evidence: `container/vibecoder/src/spawn_check.rs`,
  `worker/deno/lib/process_start.ts` — reason: fixed for `resetProcessStarter`,
  which is removed; the other two are required by #6235, whose first PR per port
  keeps "the existing TypeScript tests passing against the Rust"
- **violation** — Tests wrote executable stubs without `writeExecutableScript` —
  evidence: `worker/deno/tests/process_start_test.ts`,
  `worker/deno/tests/python_gate_start_test.ts`,
  `worker/deno/tests/tabletop_starter_test.ts` — reason: fixed in this diff
- **violation** — Two copies of the process-tree code — evidence:
  `container/vibecoder/src/start_process.rs`,
  `container/vibecoder/src/run_callbacks.rs` — reason: fixed; the callback copy
  is deleted
- **violation** — A refused or missing program looked like an ordinary exit when
  the caller discarded stderr — evidence: `worker/deno/lib/process_start.ts` —
  reason: fixed in this diff
- **violation** — Failure tests did not assert the system's cause — evidence:
  `container/vibecoder/src/start_process.rs`,
  `container/vibecoder/src/spawn_check.rs`,
  `worker/deno/tests/process_start_test.ts`,
  `worker/deno/tests/spawn_check_test.ts` — reason: fixed in this diff
- **violation** — A test with real deadlines ran in the parallel pass —
  evidence: `worker/deno/tests/process_start_test.ts` — reason: fixed; it is in
  the serial list
- **violation** — Issue 3703 was cited for the `gh` chokepoint but is about
  something else — evidence: `container/vibecoder/src/spawn_check.rs`,
  `worker/deno/lib/gh_spawn_chokepoint_check.ts` — reason: fixed; removed from
  the lines this diff changes
- **violation** — `taskkill`'s non-zero exit was ignored — evidence:
  `container/vibecoder/src/start_process.rs` — reason: fixed in this diff
- **violation** — `taskkill` was not named as outside the list and the limit —
  evidence: `SECURITY.md`, `container/vibecoder/src/start_process.rs` — reason:
  fixed in this diff; it is now on the list and has the limit
- **violation** — Two docs left out the mark as a variable the program sees —
  evidence: `docs/CONFIGURATION.md`, `docs/THREAT-MODEL.md` — reason: fixed in
  this diff
- **violation** — The stated limits of finding a detached daemon left out a
  process whose environment cannot be read — evidence:
  `container/vibecoder/src/start_process.rs`, `docs/EXTENDING.md`,
  `SECURITY.md`, `docs/THREAT-MODEL.md` — reason: fixed in this diff
- **violation** — Two comments on `helper` did not match the code — evidence:
  `container/vibecoder/src/start_process.rs` — reason: fixed in this diff
- **violation** — The list of what `hook_redaction.rs` masks left out `ps`
  stderr — evidence: `CODING-STANDARDS.md` — reason: fixed in this diff
- **violation** — A test signalled an adopted process by a pid it could not
  prove was its own — evidence: `container/vibecoder/src/start_process.rs` —
  reason: fixed in this diff; the process now ends by itself
- **clean** — Australian English, named tests exist, stub contracts, twinned
  rules, forward references to #6365, doc comment placement, commit safety, no
  secrets printed; no edited expectation lost its guard

Both reviewers read the branch again at `92d567cb0`. After the fixes in
`5f97578d9` the Standards reviewer confirmed its three findings fixed and found
nothing new; the Spec reviewer kept all three criteria at partial. After that
reading, two comment lines in `start_process.rs` changed, and the PR review's
`DO_NOT_TRACK` finding added names to the common list, two test checks and the
matching docs.

## Test Plan

New:

- `worker/deno/tests/process_start_test.ts`: refusal, timeout with children
  (also after stderr that ends mid-line, red before its fix, and with the daemon
  of a start nested inside `git`, red with the outer mark dropped), discarded
  stderr, caller abort, environment, `safe.directory` repair, missing starter,
  and that only the image switches it on. "a copy of the whole environment does
  not pass the allow-list" was red before its fix (`secret=fake-value`).
- `worker/deno/tests/python_gate_start_test.ts`: a `uv` failure's exit code and
  environment.
- `worker/deno/tests/spawn_check_test.ts`: a malformed, failed or missing
  `spawn-check` is an error, never a clean scan.
- `worker/deno/tests/quality_gate_test.ts`: a direct spawn fails each of the
  three checks by file and line; a crate that does not build fails all three
  with cargo's error.
- `worker/deno/tests/tabletop_starter_test.ts`: the three starter cases of the
  tabletop, against the real starter, an open one, a missing one and one whose
  commit fails. With the clone read-only, four of its five tests were red before
  the fixtures moved to a temporary directory.
- Rust unit tests in `start_process.rs`, `spawn_check.rs`, `python_gate.rs` and
  `run_callbacks.rs` (an orphan of a running hook is stopped too), including the
  ten-second tool limit, a reused pid after the child is reaped, a daemon in
  another session whose parent has gone (red before the mark: "daemon is still
  running"), `each_start_adds_its_own_mark_to_the_ones_it_was_given`,
  `a_timeout_message_makes_no_claim_about_children`, and
  `a_failed_tool_is_reported_with_its_stderr_redacted`.
- For the image's settings, both in `start_process.rs` and both red before the
  fix: `only_admitted_variables_reach_the_child` now asserts that the child
  receives `DO_NOT_TRACK=1`, and
  `every_group_passes_on_the_settings_the_image_bakes_in` reads the
  `Containerfile` and fails for any `ENV` a group drops, apart from the worker's
  own three.

Edited:

- `worker/deno/tests/gh_spawn_chokepoint_check_test.ts`,
  `worker/deno/tests/git_spawn_chokepoint_check_test.ts` and
  `worker/deno/tests/spawn_timeout_check_test.ts`: `await` added, assertions
  unchanged.
- `worker/deno/tests/source_scan_hidden_code_6153_test.ts`: `await` added, and
  the git and timeout checks join the list.
- `worker/deno/tests/spawn_chokepoint_scan_test.ts`: cases use `gh` and `git`
  instead of a made-up `docker` rule, which the Rust does not take. The
  exemption, allow-list and test-file cases use the real paths in the Rust
  table. The comment case has a fixture that would match if comments were not
  stripped, and a control that does match. **One case dropped**: "without rules
  the indirection is invisible". Obsolete behaviour: a caller could pass no
  indirection rules and get only the literal pattern; the Rust checks always
  apply their rules. What remains, that the indirection rule leaves another
  binary alone, is covered by
  `worker/deno/tests/spawn_chokepoint_scan_test.ts::scanContentForGhSpawn - an indirect spawn of another binary is left alone`.
- `worker/deno/tests/spawn_chokepoint_indirection_1378_test.ts`: comment only.
- `container/vibecoder/src/run_callbacks.rs`: its test
  `only_descendants_that_are_still_the_same_process_are_selected` moved with the
  code it covers. The same scenario is now
  `container/vibecoder/src/start_process.rs::only_processes_still_the_same_are_followed`.
- `container/vibecoder/tests/log_dir_cli.rs` (from `main`): a reasoned
  `#[expect(clippy::disallowed_methods)]` on the helper that starts the program
  under test, which this branch's `clippy.toml` otherwise refuses. Assertions
  unchanged.
- `worker/deno/tests/fixtures/fleet_babysitter_container_preload.ts`: the real
  `git ls-tree` of the checkout now omits paths that are no longer on disk.
  Before a merge is committed, `HEAD` still lists the files it deletes, and "the
  non-watch container repair exits non-zero after cleanup despite a pending
  special-file open" failed on `lstat` of the deleted
  `log_dir_resolution_test.ts`. Assertions unchanged.

Results:

Run on this branch merged with `main` at `19f857101`:

- `cargo fmt --check` and `cargo clippy --all-targets --locked -- -D warnings`:
  passed.
- `cargo test --locked`: 98 passed, 0 failed.
- `deno task check`, `deno lint`, `deno fmt --check` and markdownlint: passed.
- `deno task test:unit` over the test files this branch changes, those that name
  `SECURITY.md`, `docs/EXTENDING.md`, `process_start` or the crate, and those
  that load the babysitter preload: 1,628 passed in the parallel pass and 87 in
  the serial pass, 0 failed. The runner leaves out the two integration-suite
  files among them, `run_sh_launcher_test.ts` and
  `setup_provider_credential_flow_test.ts`.
- The three checks over the merged tree found no violations: 1,533 files for
  `gh`, 1,531 for `git` and 1,494 for time limits.
- Not run: the full `./quality.sh`, any Windows or macOS build or test, so the
  `taskkill` and `ps` paths are unproven there, and the capability evaluation's
  `--live` mode.
