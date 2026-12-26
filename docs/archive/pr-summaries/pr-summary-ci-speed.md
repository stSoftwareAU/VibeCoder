# Cut the pull request CI wait: split the launcher suites and stop running them three times

## Summary

The Quality workflow took 16 to 20 minutes for one pull request, and almost all
of it was the Deno test jobs. The launcher suites now run in three parts on
separate runners, no longer repeat in jobs that did not need them, and the unit
shards run their files in parallel, as the local gate already does.

## Spec

### Intent and Rationale

- `validate (container)`, `validate (no-runtime)` and the integration job each
  ran the whole `run.sh` launcher suite, 9 to 11 minutes a time, one test at a
  time. `gate` waits for all three, so they set the length of every run.
- The unit shards ran one file at a time on a four-core runner.

### Essential Design Decisions

- `run_sh_launcher_test.ts` is now three files, with the same 139 tests and a
  shared fixture. CI runs the launcher and worker suites in three parts per leg
  (`lib/integration_test_manifest.ts`), balanced by measured time.
- The parts use separate runners and not `--parallel`, because several of these
  tests time a watchdog.
- The unit shards and the integration job leave out the suites the `run-mode`
  legs run. Both legs are behind the required `gate`, so nothing that could
  block a merge stops doing so.
- The unit shards use `--parallel --no-check`. The test that broke it
  before was `run_bootstrap_command_test.ts`: it exported a `PATH` of `/usr/bin`
  into the process every test worker shares, so `quality_gate_test.ts` could not
  find `deno`. The command now takes its prelude dependencies as a parameter and
  the test passes its own `setEnv`.
  The `validate` job type-checks every test file.
- The integration job, which `gate` also waits for, runs on two runners.
- The local gate and a plain `deno task test:integration` run what they ran
  before.

### Undiscoverable Facts

- Check names change: `validate (container)` becomes `validate (container 1/3)`
  and so on. The ruleset requires `gate` alone, so it needs no edit.

## Evidence

CI configuration and tests only; there is no UI to screenshot.

```mermaid
flowchart LR
    V[validate] --> G[gate]
    T["unit shards 1-4, parallel files"] --> G
    C["container leg, parts 1-3"] --> G
    N["no-runtime leg, parts 1-3"] --> G
    I["integration shards 1-2"] --> G
```

- Step times come from Quality run 51895855573: 999 s and 1001 s for the two
  launcher legs, 1040 s for the integration job, and 440 to 695 s for the unit
  shards.
- The three new parts pass 406 tests with 1 ignored, the same counts the single
  job reported before the split.
- The parallel pass of unit shard 2 took 2m42s with `--parallel` on a four-core
  container, against 7m28s in CI. Its 10 failures there also fail one file at a
  time, so they come from that container and not from running in parallel.

## Test Plan

- `run_bootstrap_command_test.ts`: the process `PATH` is unchanged after the
  command runs, and the export goes to the injected map.
- `test_shard_plan_test.ts`: every test file runs in some CI job, the workflow
  runs every shard and part, each part runs one file at a time, and the
  integration shards leave out only the `run-mode` files.
- `integration_test_manifest_test.ts`: a suite that spawns through the new
  fixture still counts as an integration suite.
- Existing tests moved, not changed: 40, 89 and 10 cases in the three
  `run_sh_launcher*` files make the original 139.
