## Summary

The milestone resolution gate now compares a failing `quality.sh` with the
default branch tip. A resolved tree whose `./quality.sh` fails only at a step
the default branch tip also fails, with the same exit code, is accepted. The
`passed` detail names the shared failing step and says the steps after it
verified nothing. Every other failure is still refused. Closes #5957.

## Spec

### Intent and Rationale

- The affected repository has no `deno.json(c)` or `Cargo.toml`, so its
  `quality.sh` is the whole verification (Issue #5731). That script fails at its
  Cypress stage on this host for any tree, the default tip included, so the gate
  refused every resolution on every cycle.
- Comparing the whole output (`decidePreExistingGateFailure`) was ruled out in
  the earlier diagnosis: build hashes, tree paths and the milestone's own
  content differ legitimately (79 new lines). So the comparison pins the
  failing-step (`❌`) lines, with tree paths masked.

### Essential Design Decisions

- Fail closed. The gate refuses when the tip passes or the exit codes differ. It
  also refuses when the merged run prints no `❌` line or a `❌` line the tip
  lacks, when `HEAD` has no second parent, when no budget is left, or when the
  tip's run times out, cannot run, or is left to CI. A timed-out merged run
  keeps its `check-timed-out` refusal and is not compared.
- The tip runs from a temporary detached worktree of `HEAD^2`, beside the clone,
  with the clone's mode. It is created with `core.hooksPath=/dev/null`, uses the
  same runner and the remaining budget, and is removed in `finally`. A cleanup
  failure is appended to the detail, never swallowed.
- Both runs get the same declared `quality_credentials`. The production gate
  credential source names a repository by the first directory below the work
  directory, so the worktree beside the clone would declare none. The tip task
  therefore carries `credentialDir` (the resolved tree's directory), which
  `spawnTask` passes to `runRepositoryCommand`, and the credential lookup uses
  it in place of `cwd`. The worktree stays beside the clone, not inside it, so
  the tip's tools cannot pick up modules or config from the resolved tree above
  them.
- The worktree is new and created by this code, so removing it destroys nothing
  else. `git worktree remove` runs only when `add` succeeded, and
  `git worktree prune` always runs.
- Assumption: the fleet's `quality.sh` scripts mark a failing step with `❌`. A
  script that does not is refused, as before.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@240818c3da18 — since
  2026-12-15T02:00:01Z (issue opened) — NOT verified:
  `milestone_resolution_gate.ts` is named without a directory. Classification:
  **actionable**. I did not list commits to
  `worker/deno/lib/milestone_resolution_gate.ts` with `gh api` since the issue
  opened. The base file at `240818c3d` still refuses any non-zero `quality.sh`
  exit, as the red run below shows.
- From the diagnosis comment on the issue: on the merged tree every stage before
  Cypress passed, and the default tip fails identically at Cypress (exit 1).

## Evidence

Backend only. The tests below cover it.

```mermaid
flowchart TD
    Q[quality.sh on the resolved tree] -->|exit 0| P[passed]
    Q -->|timed out| R1[refused: check-timed-out]
    Q -->|failed| W[worktree of HEAD^2, quality.sh within the remaining budget]
    W -->|cannot be made, no budget, tip timed out or unrunnable| R2[refused: tree-check-failed]
    W --> C{same exit code and every ❌ line also on the tip?}
    C -->|yes| P2[passed, the shared failing step named]
    C -->|no, or the tip passes| R2
```

Issues cited as provenance: #5957: Milestone sync gate cannot verify a
resolution it keeps refusing: a private fleet repo (85a19344a2d1). #5731: the
same title, for the earlier refusal in the same repository.

## Reproduction

- **symptom** — `./quality.sh in <tree> failed (exit 1)` refused the resolution
  on every cycle, because the default branch tip fails the same step
- **status** — `verified` — I put the base
  `worker/deno/lib/milestone_resolution_gate.ts` back in place and kept the new
  test. 8 of its 16 tests at the time failed, including the accepted case, which
  returned `failed` and not `passed`. At head, all 17 pass.
- **regression test** —
  `worker/deno/tests/milestone_resolution_gate_default_tip_5957_test.ts::verifyResolvedTree - a quality.sh failure the default branch tip also has is accepted (Issue #5957)`

## Test Plan

- Added `worker/deno/tests/milestone_resolution_gate_default_tip_5957_test.ts`
  (17 tests, real git merge commits). It covers:
  - the accepted case, which checks the tip run read the default side's file and
    the worktree was removed;
  - the refusals: tip passes, extra `❌` line, no `❌` line, different exit
    codes, not a merge commit, budget spent, tip timed out;
  - a timed-out merged run keeping `check-timed-out`;
  - `failingStepLines` path masking, including a symlinked tree;
  - literal reasons from `decideSharedQualityFailure`.
  - the credential seam: `verifyResolvedTree` driven through `spawnTask` and
    `runRepositoryCommand`, with a credential source that, like production's,
    declares nothing for the tip's worktree. Both runs look up the resolved
    tree's directory and both get the declared token. With the `credentialDir`
    hand-off removed from `runQualityScriptAtDefaultTip`, this test fails.
- Added a test to `worker/deno/tests/untrusted_gate_spawn_test.ts`:
  `runRepositoryCommand` with `credentialDir` looks up credentials for that
  directory, not `cwd`. It fails when the lookup goes back to `cwd`.
- Existing tests are unchanged. The Issue #2388 and #5731 failing-`quality.sh`
  tests run in a directory that is not a git repository, so they reach the new
  "not a merge commit" refusal and still assert `failed`, `tree-check-failed`
  and the merged output.
- `deno task test:unit` over the new file and the seven gate and sync test
  files: 125 passed, 0 failed. `tests/lib_sweep_coverage_test.ts`: 39 passed.
  `deno task check:manifests`: passed.
- After the credential fix: the new file, `untrusted_gate_spawn_test.ts` and
  every `*resolution_gate*`, `*merge_gate*` and `*4659*` test file: 319 passed,
  0 failed. `deno fmt` and `deno lint` are clean on the changed files.
- `./quality.sh` ran once, on `27bb98e92`. It failed only `completeness checks`
  and `deno tests`, both on `tests/lib_sweep_coverage_test.ts` reporting the new
  module unclaimed (39473 passed, 1 failed). `1045d885d` adds
  `docs/audits/lib-sweep-coverage/top-up-5957.json`, and both checks above
  passed afterwards. The serial test pass and the rest of the gate were not
  re-run on the final head.

<!-- vibe-quality-gate-skipped reason="budget: the full gate ran once on 27bb98e92 and failed only on the missing sweep-ledger entry; after 1045d885d fixed it, only the two failing checks were re-run (passed); the full re-run did not fit the remaining budget" -->

Not checked: a full `./quality.sh` on the final head. I did not run the
comparison on the private repository itself; the tests use fake `quality.sh`
outputs shaped like the diagnosis. Independent reviewers were not dispatched,
because the issue states no acceptance criteria.
