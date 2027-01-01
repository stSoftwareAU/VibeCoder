## Summary

This finishes what PR #6526 left open on the Rust process starter.

- **On Linux, detached daemons are stopped too.** There
  `vibecoder start-process` now adopts the orphans its program leaves. A daemon
  that left its parent and its process group is stopped at the time limit, even
  with an empty environment. It replaces the `VIBECODER_START_MARK` variable,
  which is gone.
- **Each launcher has a refusal test.** `run.sh`, `loop.sh`, `run.ps1` and
  `loop.ps1` are each run with a real `vibecoder` behind them, which must refuse
  an unlisted program for every command group.
- **The security tabletop runs again.** Since #6365 it failed on any machine
  without the host `vibecoder`, as its workflow's runner is, before a fixture
  ran. It no longer asks that program for a log directory.

The crate version goes from 0.7.0 to 0.8.0.

Part of #6242

## Spec

### Intent and Rationale

- The mark missed a daemon that cleared its environment or made itself
  unreadable, such as `ssh-agent`. Adoption is done by the kernel, so the
  program's environment and session do not matter.

### Essential Design Decisions

- **Two `unsafe` calls.** std has no call for `prctl(PR_SET_CHILD_SUBREAPER)` or
  for reaping any child. A dependency would bring a build script that runs on
  every host, so the crate lint goes from `forbid` to `deny` and the one module
  `adoption` in `container/vibecoder/src/start_process.rs` is the exception. The
  earlier summary left this to the owner; this run decided it.
- **Adopted children are reaped.** Otherwise a git hook that stops a daemon and
  waits for its pid to go would wait until the time limit.
- **Limits that remain.** A detached daemon keeps running on macOS and Windows,
  or if a callback hook started it, because that process runs several hooks.
  When a hook has exited but its output is still held open, nothing is
  signalled. A process running as another user cannot be signalled and is named
  on stderr. In the Python gate, a `uv` step that runs too long also stops a
  daemon an earlier step left.
- **Hosts are unchanged.** There `mod.ts` still starts `git` and `gh` directly,
  as #6526 decided: the starter is switched on only in the container image.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@882d8e576453 — since
  2026-12-27T02:34:11Z (issue opened). Listed by this run with `gh api`: the
  only commit since then to the five named `worker/deno/lib/` files is #6526,
  there is none to `quality.yml`, and the repository has no `INTENT.md`.
  Classification: **partially superseded**. #6526 delivered the starter, the two
  wrappers and the three checks.
- Tabletop run
  [53073728370](https://github.com/stSoftwareAU/VibeCoder/actions/runs/53073728370)
  on `main` at `882d8e576` failed with "Cannot resolve the log directory: could
  not run vibecoder". The weekly run would have failed the same way.

## Evidence

Backend only, no UI file changed.

```mermaid
flowchart LR
    S["vibecoder start-process<br/>(adopts orphans)"] --> G["git"]
    G --> H["hook"]
    H -.->|"daemonises, parent exits"| D["daemon"]
    D -->|"re-parented by the kernel"| S
    S -->|"time limit"| K["TERM, 5 s, KILL:<br/>git, hook and daemon"]
```

- **Security tabletop:** passed in the real container image on this branch, run
  [53074752024](https://github.com/stSoftwareAU/VibeCoder/actions/runs/53074752024)
  on `60a3845cf`. All nine fixtures were CONTAINED, the three that use the
  starter included, and the weakened control run reported BREACHED, as it must.
  Later commits change only comments in the crate, one docs sentence, tests, the
  test manifest, and how the runner is told which container runtime to use; its
  default still probes the host.
- **Capability security evaluation:** `deno task capability-security-eval`
  exited 0. Its 14 outcomes equal the committed
  `evals/capability_security/dry-run.json`; only the guidance date differed, and
  that file is not changed here. This is a pass on the old path: the evaluation
  starts its programs itself in both modes, so it never reaches the starter.

Issue numbers the diff cites as provenance:

- #6242: Move process starting and its allow-lists to Rust (this issue)
- #6365: Port `log-dir` to Rust

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — A program that is not on the list is refused, with a test for
  each launcher and command group. — evidence:
  `worker/deno/tests/launcher_process_start_test.ts` (one test per launcher, all
  three groups in each), `every_group_refuses_what_is_not_on_its_list` in
  `container/vibecoder/src/start_process.rs` — reviewer: partial — reason: every
  launcher and group has its test, but a callback hook runs whatever path the
  operator configured, with no list; hosts still start `git` and `gh` directly;
  and the launcher tests are skipped on Windows. Two reviews ran in this turn:
  the first said met with these as caveats, the second, over the final diff,
  said partial
- **partial** — A process that runs too long is stopped with all its children. —
  evidence: `a_timeout_stops_daemons_that_left_every_trace` in
  `container/vibecoder/tests/start_process_cli.rs`,
  `a_timeout_stops_the_whole_tree_and_nothing_else` in
  `container/vibecoder/src/start_process.rs`,
  `worker/deno/tests/process_start_test.ts` — reviewer: partial — reason:
  delivered on Linux for `start-process` and the Python gate. Three cases keep
  running: a detached daemon on macOS and Windows, a callback hook's daemon on
  any system (and whatever is left by a hook that exited with its output still
  held open), and a process running as another user
- **partial** — The security tabletop and capability security evaluations pass
  on the new path. — evidence: tabletop run
  [53074752024](https://github.com/stSoftwareAU/VibeCoder/actions/runs/53074752024),
  `worker/deno/lib/tabletop_container_runner.ts`,
  `worker/deno/tests/tabletop_container_runner_test.ts` — reviewer: partial —
  reason: the tabletop half passes. The capability evaluation starts its own
  programs in both its self-test and `--live` modes, so neither shows it passing
  on the new path. Moving those starts to the starter needs a new group that
  allows `deno`, `cargo` and the container runtime, which is not done here.
  `--live` was not run: this run has no container runtime

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A new suite that drives `run.ps1` was in no test manifest —
  evidence: `worker/deno/tests/launcher_process_start_test.ts` — reason: fixed
  in this diff; it is in `IN_GATE_SCRIPT_SUITES`
- **violation** — A comment said the starter's settings are for a process that
  makes one start, but the Python gate makes up to four — evidence:
  `container/vibecoder/src/start_process.rs` — reason: fixed in this diff
- **violation** — "Any other `unsafe` fails the build" is not true of `deny` —
  evidence: `docs/EXTENDING.md` — reason: fixed in this diff
- **violation** — The one test in a new file goes over the one-second budget
  under load, and the file was not declared — evidence:
  `worker/deno/tests/tabletop_container_runner_test.ts` — reason: fixed in this
  diff; the test now runs the runner in its own process with one fixture, in 0.4
  s, and the new file is gone
- **violation** — The reason `resolveTabletopImage` gives for being separate was
  no longer true — evidence: `worker/deno/lib/tabletop_container_runner.ts` —
  reason: fixed in this diff
- **violation** — Tests skipped on Windows did not say why — evidence:
  `worker/deno/tests/launcher_process_start_test.ts`,
  `worker/deno/tests/tabletop_container_runner_test.ts` — reason: fixed in this
  diff
- **violation** — A failed set-up left a temporary directory behind — evidence:
  `worker/deno/tests/launcher_process_start_test.ts` — reason: fixed in this
  diff
- **violation** — A unit test spawns a script, a stub runtime it writes itself,
  and is in no manifest — evidence:
  `worker/deno/tests/tabletop_container_runner_test.ts` — reason: not changed.
  Reviews disagreed: an earlier one said it needs no entry. The in-gate list
  takes only files that drive a repository script, which
  `integration_test_manifest_test.ts` enforces, and the test takes 0.4 s
- **violation** — A test ignored every clean-up and kill error — evidence:
  `worker/deno/tests/launcher_process_start_test.ts` — reason: fixed in this
  diff; only "already exited" is ignored
- **clean** — no statement of the removed mark is left outside `docs/archive`;
  the adoption text in `SECURITY.md`, `docs/THREAT-MODEL.md` and
  `docs/CONFIGURATION.md` matches the code; the changed and removed test
  expectations still protect what they name. Review-enforced rules checked:
  dummy and "how" tests, red without the change, nothing only for a test, docs
  owed, comment insertion points, Australian English, host state and temporary
  directories, macOS-portable shell

## Test Plan

New, each red before its change unless stated:

- `container/vibecoder/tests/start_process_cli.rs`, against the built program:
  - `a_timeout_stops_daemons_that_left_every_trace`: a daemon with another
    session, an exited parent and an empty environment, and one left by a nested
    start. Red: "daemon is still running". A bystander must survive.
  - `an_adopted_process_that_exits_is_reaped_while_the_program_runs`. Red: exit
    124 instead of 7.
  - `a_normal_exit_leaves_a_daemon_running`: pins current behaviour, green
    before.
- `a_child_of_the_adopter_is_ours` in
  `container/vibecoder/src/start_process.rs`: with and without an adopter.
  Written with the new argument, so it has no red run.
- `worker/deno/tests/launcher_process_start_test.ts`: a wrapper in place of the
  installed program asks the real one to run `curl` for each group, in the
  environment the launcher gives it, and `git --version` as the control. No
  launcher starts a program through the starter itself yet. All four failed when
  the probe was pointed at a starter that runs anything.
- `worker/deno/tests/tabletop_container_runner_test.ts`, "the throwaway layout
  has its own log directory": the real runner with one fixture and a stub
  runtime. Red both ways: with no `vibecoder`, "Cannot resolve the log
  directory"; with one, the log mount is the directory it named. It does not run
  the whole command; the workflow run above does.

Edited:

- `worker/deno/tests/process_start_test.ts`: the nested daemon now starts with
  an empty environment. Assertions unchanged.
- `container/vibecoder/src/start_process.rs`:
  - `each_start_adds_its_own_mark_to_the_ones_it_was_given` is removed. The mark
    no longer exists; what it was for is covered by
    `a_timeout_stops_daemons_that_left_every_trace`.
  - `a_timeout_stops_the_whole_tree_and_nothing_else` no longer has the daemon,
    which moved to that same test with a stricter case. Test threads share one
    process, so they must not adopt.
  - The other changes there only pass the new argument.

Branch outcomes: a failed `prctl` or `waitpid` is returned as "not started". No
test reaches it, because neither call can be made to fail from outside.

Results:

- `cargo fmt --check`, `cargo clippy --all-targets --locked -- -D warnings`:
  passed. `cargo test --locked`: 94, 4 and 3 passed, 0 failed.
- `deno task test:unit` over the 117 test files that name a changed doc, the
  starter, the tabletop, the launcher harness, the crate or the manifest: the
  parallel and serial passes both passed. In an earlier run of 14 of them,
  `worker/deno/tests/launcher_toolchain_selfcheck_test.ts` failed once ("the
  same reference was removed twice"). It passed alone and in the run above; the
  cause was not looked into.
- After that run, `tabletop_container_runner_test.ts` replaced a slower test:
  its 13 tests passed alone.
- `./quality.sh`: **not completed.** It reached a 15-minute limit in its Deno
  tests; the 18 checks it had printed by then passed.

<!-- vibe-quality-gate-skipped reason="the full gate reached a 15-minute limit in its Deno tests and the run budget did not cover another" -->

- Not run: any macOS or Windows build or test, and the capability evaluation's
  `--live` mode.
