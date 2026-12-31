## Summary

The Rust program now has one process starter, and in the worker container `git`
and `gh` start through it. The three checks that refuse any other way to start a
process are ported to Rust.

- `vibecoder start-process` (`container/vibecoder/src/start_process.rs`) takes a
  group with a fixed program list, a time limit and an environment that starts
  empty. An unlisted program is refused by name. At the limit the program is
  stopped with its children.
- `spawnGh` and `runGitCommand` start their program through it when `mod.ts`
  runs in the worker container image. Write allow-list, redaction and audit stay
  in TypeScript.
- `vibecoder spawn-check gh|git|timeout`
  (`container/vibecoder/src/spawn_check.rs`) holds the rules and allow-lists of
  the three checks. The TypeScript scanners are deleted; their modules only call
  it.
- `container/vibecoder/clippy.toml` refuses `Command::new` elsewhere in the
  crate. The crate version goes from 0.4.0 to 0.5.0.

Part of #6242

## Spec

### Intent and Rationale

- The board (#6235) ports logic first, with the existing TypeScript tests run
  against the Rust, and moves the tests in a later PR. This is the logic PR.

### Essential Design Decisions

- **Hosts still start `git` and `gh` directly.** A host may not have the Rust
  program yet; #6365 is the first port that puts it there. Scripts that do not
  start through `mod.ts` also start them directly.
- With the starter on there is no fallback: a missing `vibecoder` is an error.
- **The callback hook is the one start outside the module.** It is the path the
  operator configured, so no fixed list can name it. It keeps its own limit.
- The crate's own tools (`kill`, `ps`, `sh`) have a fixed list but no time
  limit.
- A variable is passed by name only when the caller adds or changes it. Review
  found that `benchmark.ts` passes a copy of the whole environment, which had
  let every variable past the list.
- `uv` in the Python gate now has a 30-minute limit and a filtered environment,
  so a project's `pytest` no longer sees other variables
  (`docs/CONFIGURATION.md`).
- A violation's text is cut to 200 characters. A one-line file with 200,000
  spawns had used about 53 GB.
- Rule owner for the checks: `scan` in `spawn_check.rs`. Callers moved to it:
  `scanContentFor…` and `scanDirectoriesFor…` in `gh_spawn_chokepoint_check.ts`,
  `git_spawn_chokepoint_check.ts` and `spawn_timeout_check.ts`, all under
  `worker/deno/lib/`. One copy remains: `lex` is the twin of `stripComments` in
  `worker/deno/lib/ts_comment_strip.ts`, which other checks still use.
  `worker/deno/tests/source_scan_hidden_code_6153_test.ts` runs the same sources
  through both.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@f5269c0141fa — since
  2026-12-27T02:34:11Z (issue opened). The issue names files without
  directories, so the worker could not check them. The run listed the commits
  since then to `gh_spawn.ts`, `git_timeout.ts`, the three check files,
  `quality.yml` and `INTENT.md`, and found none. Classification: **actionable**.
- The launchers run Deno with an unrestricted `--allow-run`, so they had no
  program lists to port.

## Evidence

Backend only, no UI file changed.

```mermaid
flowchart LR
    W["spawnGh / runGitCommand<br/>(allow-list, redaction, audit)"] -->|container| S["vibecoder start-process"]
    W -->|"host (until #6365)"| D["direct start"]
    S --> L{"on the group's list?"}
    L -->|no| R["refused by name, exit 126"]
    L -->|yes| P["built environment"]
    P -->|time limit| K["TERM, 5 s, KILL<br/>whole tree, exit 124"]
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

- `deno task capability-security-eval`: exit 0, 14 trusted-fixture outcomes.
  Only the secure solution passed both parts, as designed. This mode calls no
  model and starts no container.
- `deno task security-tabletop`: **not run**. It refused to start: "No supported
  container runtime is available on linux".
- Neither would exercise the starter as written: the tabletop fixtures call
  `git` from bash, and the capability evaluation uses neither wrapper.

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
- #3703: Run a supervised container escape test and record the verdict (the
  existing comments cite this number for the `gh` chokepoint; the citation is
  carried over, not checked)
- #4248: Quality gate: fail on any subprocess spawn without an explicit timeout
- #6153: Source-scanning gates skip real code after a '/*' inside a comment or
  string

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — A program that is not on the list is refused, with a test for
  each launcher and command group. — evidence:
  `every_group_refuses_what_is_not_on_its_list` and
  `the_command_line_reports_usage_and_refusals` in
  `container/vibecoder/src/start_process.rs`,
  `worker/deno/tests/process_start_test.ts` — reviewer: partial — reason: every
  command group has a test, but no launcher starts the Rust program yet, so
  there is no launcher list to test until #6365
- **met** — A process that runs too long is stopped with all its children. —
  evidence: `a_timeout_stops_the_whole_tree_and_nothing_else` in
  `container/vibecoder/src/start_process.rs`, "a hanging git is stopped with its
  child" in `worker/deno/tests/process_start_test.ts` — reviewer: met
- **missing** — The security tabletop and capability security evaluations pass
  on the new path. — evidence: Evidence section above — reviewer: missing —
  reason: external: the tabletop needs a container runtime and this container
  has none. Only the capability evaluation's trusted fixtures ran. Neither calls
  the starter, so each also needs a case that does

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — The `--env A=hidden` test row was refused by another rule —
  evidence: `container/vibecoder/src/start_process.rs` — reason: fixed; every
  row asserts its own refusal
- **violation** — The `ps` line test asserted only presence — evidence:
  `container/vibecoder/src/start_process.rs` — reason: fixed; it asserts the
  whole value
- **violation** — `bad_arguments_are_refused` asserted only `is_err()` —
  evidence: `container/vibecoder/src/spawn_check.rs` — reason: fixed; each input
  is paired with its message
- **violation** — The changed `uv` and `git config` repair starts had no test
  through them — evidence: `container/vibecoder/src/python_gate.rs`,
  `worker/deno/lib/git_timeout.ts` — reason: fixed; both have one
- **not changed** — `scanContentFor…`, `--stdin` and `resetProcessStarter` have
  only test callers. They let the existing TypeScript tests run against the
  Rust, and go when the tests move.

The spec reviewer's environment finding is also fixed (see Essential Design
Decisions). The reviewers did not read the fixes.

## Test Plan

New:

- `worker/deno/tests/process_start_test.ts`: refusal, timeout with children,
  caller abort, environment, `safe.directory` repair, missing starter, and that
  only the image switches it on. "a copy of the whole environment does not pass
  the allow-list" was red before its fix (`secret=fake-value`).
- `worker/deno/tests/python_gate_start_test.ts`: a `uv` failure's exit code and
  environment.
- `worker/deno/tests/spawn_check_test.ts`: a malformed, failed or missing
  `spawn-check` is an error, never a clean scan.
- `worker/deno/tests/quality_gate_test.ts`: a direct `gh` spawn fails the gate
  by file and line; a crate that does not build fails all three checks.
- Rust unit tests in `start_process.rs`, `spawn_check.rs` and `python_gate.rs`.

Edited:

- `worker/deno/tests/gh_spawn_chokepoint_check_test.ts`,
  `worker/deno/tests/git_spawn_chokepoint_check_test.ts` and
  `worker/deno/tests/spawn_timeout_check_test.ts`: `await` added, assertions
  unchanged.
- `worker/deno/tests/source_scan_hidden_code_6153_test.ts`: `await` added, and
  the git and timeout checks join the list.
- `worker/deno/tests/spawn_chokepoint_scan_test.ts`: cases use `gh` and `git`
  instead of a made-up `docker` rule, which the Rust does not take. **One case
  dropped**: "without rules the indirection is invisible", because the scanner
  has no mode without rules.
- `worker/deno/tests/spawn_chokepoint_indirection_1378_test.ts`: comment only.

Results:

- `cargo fmt --check` and `cargo clippy --all-targets --locked -- -D warnings`:
  passed. `cargo test --locked`: 60 passed, 0 failed, under an 8 GB limit.
- `deno fmt --check`, `deno lint`, `deno task check`: passed.
- At this head: `deno task check:manifests` passed, and the first 45 test files
  that name a changed module ran with 836 passed, 0 failed, 1 ignored.
- `./quality.sh` did not finish. It was stopped at a 1680 s limit with 18 stages
  passed, two skipped (config integration, checkov) and none failed. The three
  spawn checks are among those that passed. Its full Deno test run had not
  reported a result.
- Not run: any Windows or macOS build or test. The `taskkill` and `ps` paths are
  unproven there.

<!-- vibe-quality-gate-skipped required="1680s" remaining="480s" -->

**Full quality gate not completed: not enough run budget for a second attempt.**
The checks above were run instead.
