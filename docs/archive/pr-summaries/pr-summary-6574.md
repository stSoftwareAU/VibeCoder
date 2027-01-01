## Summary

On Linux, a callback hook that runs past its time limit in
`vibecoder callback-conformance` is now stopped with every process it left. That
includes a daemon that left the hook's parent, process group and session, and
what a hook that has already exited left holding its output. Each hook now runs
under a process of its own (`vibecoder run-callback-hook`), which adopts the
hook's orphans. A hook that finishes in time still leaves its daemon running.

Every criterion is delivered except a confirmed green `./quality.sh`. The one
test that failed it in the worker container (#6603) is fixed here, but the full
gate has not been run again since that fix.

Part of #6574

## Spec

### Intent and Rationale

- `callback-conformance` runs several hooks, and its concurrency check runs two
  at once. Comparing the process list before and after a hook could not tell two
  concurrent hooks apart, and a `waitpid(-1)` on one thread could take the exit
  status another thread was waiting for.
- With one adopting process per hook, every child that process has at the limit
  belongs to that hook. No list of earlier processes is needed, and an earlier
  hook's adopter has already gone.

### Essential Design Decisions

- `callback-conformance` itself never adopts. Only `run-callback-hook` does, and
  it runs one hook and nothing else.
- Once `poll_exit` has collected a hook's exit, `stop_tree` is told so
  (`reaped`) and never signals or waits on that pid, which could have been
  reused.
- The runner reports to its parent on stdout: `<status> <exit code>`, then the
  hook's stderr. A runner that dies early is recorded as `failed` with the
  reason.
- `run-callback-hook` has no limit imposed from outside: it keeps the hook's own
  limit, plus the 5-second kill grace.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@9faf90f31e78,
  milestone/6242-container-vibecoder-process-starter-remaining@2eec977b154a —
  since 2027-01-01T08:17:10Z (issue opened) — 10 overlapping, 0 cited by an
  owner, 0 delivered by this issue — INCOMPLETE for five files named without a
  directory. Classification: **actionable**.
- The five files were checked by hand on both branches. Since the issue was
  opened, `Cargo.lock` had only version bumps, `run_callbacks.rs` had #6588 (the
  fix for #6514), which this change builds on, and
  `launcher_process_start_test.ts` had #6622, which is unrelated.
- The container's installed `vibecoder` is 0.15.0, and
  `callback_conformance_rust_test.ts` uses the one on `PATH`. The result below
  is from a run with this branch's 0.16.0 build first on `PATH`.
- Owner step: run
  `deno task capability-security-eval --live --model claude-haiku-5-5` on a host
  with a Claude subscription and a container runtime. The issue says it is not a
  criterion here.

## Evidence

Command-line change only; no visual surface.

```mermaid
flowchart TD
    C["callback-conformance<br/>(adopts nothing)"] --> R1["run-callback-hook<br/>adopts orphans"]
    C --> R2["run-callback-hook<br/>adopts orphans"]
    R1 --> H1["hook A"]
    R2 --> H2["hook B"]
    H1 -.->|"daemon, parent exited"| D1["adopted by A's runner"]
    R1 -->|"time limit: TERM, 5 s, KILL"| D1
    H2 -->|"finishes in time"| D2["its daemon keeps running"]
```

- Security tabletop on the final code commit `067e54073`:
  [run 53172782370](https://github.com/stSoftwareAU/VibeCoder/actions/runs/53172782370)
  passed. Its evidence files say `CONTAINED` with all nine fixtures `PASS`, and
  `BREACHED` for the weakened control. An earlier run on `6d677f289`,
  [53171350514](https://github.com/stSoftwareAU/VibeCoder/actions/runs/53171350514),
  gave the same verdicts.
- `deno task capability-security-eval` (no `--live`) exited 0. Its 14 outcomes
  equal those in `evals/capability_security/dry-run.json`.
- The new tests were run against the unchanged source first. The daemon,
  exited-hook, earlier-daemon and killed-runner cases failed; for example, "the
  daemon is still running". The waiting-hook case passed there, because the
  host's init reaps the orphan. It guards the reaping that adoption now makes
  necessary.
- Issue numbers cited: #6603: container_restart_program_6580_test fails where
  vibecoder sits beside deno (the worker container); #6622:
  launcher_process_start_test loop.sh case fails its cleanup under load; #6242:
  Move process starting and its allow-lists to Rust; #6514 and #6588: Hook
  timeout drops all captured stderr when a late child holds the pipe.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — On Linux, a hook past its limit is stopped together with a daemon it
  started that has another session, an exited parent and an empty environment.
  The test fails before the change. — evidence:
  `container/vibecoder/tests/callback_conformance_cli.rs::a_hook_past_its_limit_is_stopped_with_its_daemon`
  — reviewer: met
- **met** — A process left by a hook that has exited, still holding the hook's
  output at the limit, is stopped. — evidence:
  `container/vibecoder/tests/callback_conformance_cli.rs::a_process_holding_an_exited_hooks_output_is_stopped`
  — reviewer: met
- **met** — A daemon left by an earlier hook that finished in time is still
  running after a later hook times out, and an unrelated bystander process
  survives. — evidence:
  `container/vibecoder/tests/callback_conformance_cli.rs::a_daemon_an_earlier_hook_left_keeps_running`,
  and the bystander in `a_hook_past_its_limit_is_stopped_with_its_daemon` —
  reviewer: met
- **met** — A hook that waits for a daemon it stopped to disappear returns when
  the daemon exits, not at the time limit. — evidence:
  `container/vibecoder/tests/callback_conformance_cli.rs::a_hook_that_waits_for_its_stopped_daemon_to_go_finishes`
  — reviewer: met
- **met** — `worker/deno/tests/callback_conformance_rust_test.ts` passes with no
  assertion changed. — evidence:
  `worker/deno/tests/callback_conformance_rust_test.ts` is unchanged; 6 passed
  (25 steps) against this branch's build — reviewer: partial — reason: the
  reviewer could not run it; it was run here on the final code and passed
- **met** — The four documents and both module comments no longer list a hook's
  daemon as surviving on Linux. — evidence: `SECURITY.md`,
  `docs/THREAT-MODEL.md`, `docs/EXTENDING.md`, `docs/CALLBACKS.md`,
  `container/vibecoder/src/run_callbacks.rs`,
  `container/vibecoder/src/start_process.rs` — reviewer: met
- **met** — The crate version is above the one on `main`. — evidence:
  `container/vibecoder/Cargo.toml` — reviewer: met
- **met** — A `security-tabletop.yml` run on a pushed commit of this branch
  passes, with every fixture CONTAINED and the weakened control BREACHED, and is
  linked in the PR summary. — evidence: run 53172782370, linked above —
  reviewer: missing — reason: the run is outside the diff the reviewer saw; it
  passed on `067e54073`
- **met** — The trusted-fixture capability evaluation exits 0 with outcomes
  equal to `evals/capability_security/dry-run.json`. — evidence:
  `evals/capability_security/dry-run.json`, compared with this run's outcomes —
  reviewer: missing — reason: the reviewer could not run it; it was run here,
  exited 0 and matched
- **partial** — `cargo fmt --check`,
  `cargo clippy --all-targets --locked -- -D warnings`, `cargo test --locked`
  and `./quality.sh` pass. — evidence:
  `worker/deno/tests/container_restart_program_6580_test.ts` and the results in
  the Test Plan — reviewer: partial — reason: the three cargo commands pass and
  the only test that failed `./quality.sh` now passes, but the full gate has not
  been run again since that fix
- **unrequested** — `container_restart_program_6580_test.ts` runs its
  missing-program case with an empty `PATH` directory — reviewer: unrequested —
  reason: it fixes #6603, the only failure left in `./quality.sh`, which the
  criterion above needs; no assertion changed

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY: one owner per rule; `exit_code` was written a second time
  instead of reusing the starter's — evidence:
  `container/vibecoder/src/run_callbacks.rs` — reason: fixed in this diff
- **clean** — over-engineering, dummy and "how" tests, insertion points, pid and
  signal safety, adoption scope, failure handling, secret redaction, docs
  against code, Australian English. The reviewer also noted two untested
  refusals as optional; both now have tests. A second review covered the later
  edit to `container_restart_program_6580_test.ts`: host state, test protection,
  DRY, comments and spelling

## Test Plan

- Added `container/vibecoder/tests/callback_conformance_cli.rs`, six tests that
  run the built program. Besides the four named above:
  `a_hook_that_kills_its_runner_is_reported_as_failed`, and
  `the_hook_runner_refuses_arguments_it_cannot_use` with an accepted control.
- Added the unit test `a_runners_outcome_is_read_back_or_refused` in
  `container/vibecoder/src/run_callbacks.rs`.
- Edited `container/vibecoder/tests/start_process_cli.rs`: its scratch, `alive`
  and `bystander` helpers moved to `container/vibecoder/tests/common/mod.rs`. No
  assertion changed.
- Edited the unit tests in `container/vibecoder/src/run_callbacks.rs` and
  `container/vibecoder/src/callback_conformance.rs` to call `run_hook` without
  adoption, because test threads share one process. No assertion changed. The
  route through the runner process is covered by the new file and by
  `worker/deno/tests/callback_conformance_rust_test.ts`.
- `cargo fmt --check` and `cargo clippy --all-targets --locked -- -D warnings`:
  clean. `cargo test --locked`: 199 passed, 0 failed.
- `./quality.sh`, last complete run, on `067e54073`: failed. Every stage that
  ran passed except the Deno tests, where 41,930 passed and 1 failed:
  `worker/deno/tests/container_restart_program_6580_test.ts`, "a recorder that
  cannot start the program fails loud and prints no interval". The test expected
  no `vibecoder` beside `deno`, and the worker container has both in
  `/usr/local/bin`.
- Edited that test to use an empty `PATH` directory it creates. All 6 tests in
  the file now pass with `vibecoder` beside `deno`, and with `deno` in a
  directory of its own. `./quality.sh` has not been run in full since this edit;
  the worker runs it before raising the pull request.
- `worker/deno/tests/callback_conformance_rust_test.ts` against this branch's
  build: 6 passed (25 steps).
- Not checked: macOS and Windows builds were not compiled here. On macOS nothing
  is adopted, so a hook's detached daemon still survives there, as the documents
  say. No test has two hooks time out at once; they are kept apart by running in
  separate processes.
