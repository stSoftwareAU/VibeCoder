## Summary

Rust build caches were reclaimed only after a host had already hit its disk
floor, and agent-worktree `target` directories were never reached. Now every
launch runs `reclaim-host-caches`. On a host with room, a routine sweep removes
CACHEDIR.TAG-signed cargo caches that have gone unused for longer than
`host_cache_reclaim_routine_age_hours` (default 168, a week). It uses the same
guards as before. The walk now goes six levels deep, so it reaches
`~/src/<repo>/.claude/worktrees/<name>/target`. Closes #5744.

## Spec

### Intent and Rationale

- GRQ-23 hit the floor three times on Rust `target/` directories (2026-10-12,
  2026-10-29, 2026-11-17). GRQ-25 had about 60 `disk-full` parks or failures in
  the three days to 2026-12-02. The Issue #4498 reclaim acted only below floor +
  headroom, so runs were already parking by the time it ran. Caches then built
  up again until the next crisis.
- The issue asks for the existing mechanism to be extended, not a parallel one.
  The routine sweep is an extra option on `reclaimHostCaches`. It passes through
  the same candidate walk, the same guards (process table, `.git`, protected
  paths, ownership, real path, no symlinks) and the same `[HOST_CACHE_RECLAIM]`
  lines.

### Essential Design Decisions

- **One pass, two ages.** `reclaimHostCaches` takes an optional
  `routineMinAgeMs`. Eligible caches are still removed oldest first. Below the
  target, anything past `host_cache_reclaim_min_age_hours` (24 h) goes, as
  before. Once the target is met, removal goes on only while the next cache is
  idle past the routine age. Oldest-first order makes that a simple `break`.
  Each removal records `routine: true` when only the routine age justified it,
  and its log line ends `, routine sweep)`. If `routineMinAgeMs` is not set, the
  old early return applies unchanged.
- **The launchers always call the command.** `run.sh` replaces
  `reclaim_host_caches_if_short` with `reclaim_host_caches_each_launch`, and
  `run.ps1` drops its `$cacheFreeBytes -lt …` guard. The floor-plus-cargo-
  headroom decision is now made only in the command, which already applied
  `EPHEMERAL_CARGO_HEADROOM_BYTES`. `run.sh` keeps `CARGO_BUILD_HEADROOM_KB`
  only to choose its `host-cache-reclaim:` log line (short, or routine sweep).
  It still runs once per launch, and a failure still never blocks the launch.
- **Depth 6, hidden directories not walked.** `DEFAULT_WALK_DEPTH` goes from 4
  to 6, because the agent-worktree target sits at depth 5. Depth 6 alone took
  about 72 s on GRQ-23. Almost all of that was one data cache in a private
  repository's `.cache` under `~/src`, with about 177,000 directories. Since the
  sweep now runs every launch, the walk checks a hidden directory for a tag but
  does not descend into it, with `.claude` as the exception. `.git`, `.cache`
  and `.venv` hold tool state, not cargo output. With that rule the depth-6 walk
  takes about 14 s on GRQ-23, the same as the old depth-4 walk.
- **Quiet routine runs.** A launch that was not short does not list every cache
  it kept, since it runs every launch. A sweep that removed nothing prints one
  `nothing to do: …` line. Skip lines still appear on a launch that was short,
  where they explain why the host stays short.
- **Config, not env.** The routine age is the new `.config.json` key
  `host_cache_reclaim_routine_age_hours`. It must be a positive number, and a
  bad value is refused and named, like the other reclaim keys. The key is
  registered in `config_unknown_keys.ts` and in
  `docs/audits/release-contract.txt` (an addition, regenerated with
  `deno task release-contract`).

### Undiscoverable Facts

- On GRQ-23, a private repository's `.cache` data directory holds about 177,000
  directories within six levels of `~/src`. A plain depth-6 walk would spend
  about a minute in it on every launch.
- On GRQ-23 today (2026-12-03) the dry run found no CACHEDIR.TAG cache under
  `~/src`, `/tmp` or `/private/tmp`, and the data volume has 181 GB free.

## Evidence

This is a backend and launcher change with no UI files, so the evidence is the
tests below plus a dry run on GRQ-23 (removal stubbed): depth 6 with the hidden
rule took 14.0 s, against 72.2 s without the rule and 14.2 s for the old
depth 4.

```mermaid
flowchart TD
    L[every launch] --> C[reclaim-host-caches]
    C --> S{short of floor<br/>plus headroom?}
    S -->|yes| P[remove caches idle over 24 h,<br/>oldest first, until the target]
    P --> R
    S -->|no| R[routine sweep: also remove<br/>caches idle over 168 h]
    R --> G[same guards: tag, process table,<br/>.git, protected, owner, real path]
```

## Reproduction

- **symptom** — a host with idle cargo caches but free space above floor +
  headroom kept them until it ran short. A tagged `target` under
  `<root>/repo/.claude/worktrees/w/target` was never found.
- **status** — `verified` — the new tests were written first and failed on the
  base: ten in `host_cache_reclaim_test.ts`, the inverted run.sh and run.ps1
  launcher tests, and the inverted harness stub test.
- **regression test** —
  `worker/deno/tests/host_cache_reclaim_test.ts::routine sweep: well above floor plus headroom, a cache idle past the routine age is removed and one idle less is kept (Issue #5744)`
  and
  `worker/deno/tests/host_cache_reclaim_test.ts::an agent-worktree target at <root>/repo/.claude/worktrees/w/target is found and removed (Issue #5744)`

## Test Plan

New tests in `worker/deno/tests/host_cache_reclaim_test.ts` (all red on base):

- routine sweep removes a cache idle 10 days and keeps one idle 3 days, on a
  host 400 GiB free;
- routine sweep never removes a cache held open by a running process (idle 30
  days), and reports `held open by a running process`;
- a short host removes the oldest cache to meet the target, then a further cache
  past the routine age, and keeps a 2-day one (`routine` flags `[false, true]`);
- the agent-worktree target at depth 5 is found and removed;
- a hidden directory is checked for a tag but not walked (`.cache/x/target`
  kept, a tagged `.tmpAbC123` removed);
- config: the routine age defaults to 168 h and is read when present; zero,
  negative and string values are refused and the key is named;
- command: a roomy host's routine sweep removes the old cache, says
  `routine sweep`, and lists no skips; `host_cache_reclaim_routine_age_hours` is
  honoured.
- Backward-compatibility guard (green on base, as expected): with no routine age
  set, a host above its target is left alone.

Existing tests changed, because the behaviour changed on purpose:

- `the walk stops at depth four …` became
  `… depth six …, one at depth seven
  is not (Issue #5744)`. The bound moved
  from 4 to 6.
- `the launchers start the reclaim at the floor plus the cargo build headroom
  (Issue #4540)`
  keeps its run.sh assertions but drops the run.ps1 source-text assertions.
  run.ps1 no longer gates the call, and the command applies the headroom itself.
  The run.ps1 behaviour tests cover both sides of the headroom.
- `run.sh - a host above its claiming floor does not run the cache reclaim`
  became `… still runs the cache reclaim for its routine sweep (Issue
  #5744)`.
  It asserts the command was called with the floor and that `run_core.log` says
  `routine sweep`.
- `run.ps1 - a host with the floor plus the cargo build headroom free does not
  run the host cache reclaim`
  became `… still runs … for its routine sweep`. It no longer needs the drive to
  have 30 GB free, so it runs on every host.
- `the plain shared harness does not reclaim on a host above its floor` became
  `… answers reclaim-host-caches itself on a host above its floor too`. The stub
  must answer on a roomy host too, because the real command would sweep the test
  host's own `/tmp`.
- `config_unknown_keys_test.ts` adds the new key to its record built from the
  exported key constants.
- `integration_test_manifest.ts`: the reason `host_cache_reclaim_test.ts` is a
  script-reading unit test now names run.sh only, since it no longer reads
  run.ps1.

Runs (targeted; CI does the wide run):

- `deno test -A tests/host_cache_reclaim_test.ts tests/config_unknown_keys_test.ts`:
  141 passed, 0 failed.
- `tests/run_ps1_launcher_test.ts`: 49 passed, 0 failed (pwsh 7).
- `tests/run_sh_launcher_test.ts`: 129 passed, 0 failed when run alone (24 min).
  In one earlier run, with five launcher suites in parallel,
  `run.sh - a silent guest that still answers is left to the deadline (Issue #5161)`
  failed once. It passed alone, both on its own and in the full file run. It is
  a timing test (18 s alone), and the reclaim is stubbed in the harness, so the
  failure is load-dependent. It is recorded here rather than dismissed.
- `tests/launcher_harness_reclaim_stub_test.ts` 2 passed;
  `tests/launcher_parity_test.ts` 25 passed; `tests/run_sh_upgrade_test.ts` 3
  passed.
- `integration_test_manifest_test.ts`, `integration_source_classifier_test.ts`
  and `best_practices_test_classification_test.ts`: 42 passed, 0 failed.
- Docs and contract tests (`config_docs_consistency`, `markdown_anchors`,
  `doc_prose_claims`, `release_contract` and 23 more): 304 passed, 0 failed.
- `deno fmt --check`, `deno lint` and `deno check` on the eight changed `.ts`
  files: clean. `shellcheck run.sh`: clean.
  `markdownlint-cli2 docs/CONTAINER.md docs/CONFIGURATION.md`: 0 errors.

## Not checked

- No fleet host has run the routine sweep yet. GRQ-25 is first exercised on its
  next launch after this merges.
- The walk's cost was measured only on GRQ-23. A host with a huge non-hidden
  tree within six levels of `~/src` or `/tmp` will spend more time walking. That
  walk is bounded by the launcher's 600 s limit on the command.
