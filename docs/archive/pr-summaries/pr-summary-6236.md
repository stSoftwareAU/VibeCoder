## Summary

Moved stale-workdir classification, deletion and branch-rescue decisions to Rust.
The existing TypeScript tests exercise the Rust through transport adapters;
there is no TypeScript cleanup or rescue fallback. This delivers the first
logic-port increment in the required eight-PR sequence.

Part of #6236

- [x] Establish the stale-workdir baseline and switch its logic to Rust.
- [ ] Transfer stale-workdir tests to Rust in the next PR.
- [ ] Port session-sweep logic, then its tests.
- [ ] Port log-rotation logic, then its tests.
- [ ] Port worker-log-gzip logic, then its tests.

## Spec

### Intent and Rationale

- #6235 requires one logic PR followed by one test PR for each port. This
  increment keeps the existing behavioural tests and their injected seams.
- Rust requests ownership, protected-branch and git effects from their existing
  TypeScript owners, preserving timed, audited pushes and shared callers.

### Essential Design Decisions

- `work_root_reserved.ts` owns the reserved names for disk, volume and worktree
  maintenance; the cleanup transport sends them to Rust. Shared rescue uses
  `unpushed_branch_rescue.rs` through `unpushed_branch_rescue.ts`.
- Rust previews stale candidates, then applies rescue results after rechecking
  freshness. A newly stale directory without a rescue result survives.
- Rescue replays replies to request the next effect without repeating git
  commands. This preserves the injected runners without adding dependencies.
- Existing deletion policy is retained: partial clones are disposable; stale
  clones require branch rescue. This port does not add a separate stash,
  reflog, untracked-file, ignored-file or local-config preservation policy.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@311cb82aed79 — since
  2026-12-27T02:33:57Z (issue opened). Classification: actionable. Manual GitHub
  API queries for the resolved four implementation paths, quality.yml and
  INTENT.md found no later commits; INTENT.md is absent at the reviewed head.
- Launcher tracing: run.sh and run.ps1 launch the container; its entrypoint
  calls run-entrypoint, then run_worker.ts invokes run_housekeeping.ts.
  Stale-workdir and its shared volume-tier rescue are housekeeping commands.
- The original stale-workdir library and command suites passed 33 tests before
  replacement. The unchanged suites also passed against Rust.
- Independent sub-agent reviews were not run: this executor was explicitly
  instructed not to delegate. No independent-review provenance is claimed.

## Evidence

Backend/CLI change. Both Rust files are registered in CONTAINER_IMAGE_INPUTS.
The existing quality.yml → validate-scripts path builds Rust before the Deno
suite and requires Rust formatting, Clippy and tests. CI behaviour is unchanged.

```mermaid
sequenceDiagram
    participant H as Housekeeping
    participant T as TypeScript transport
    participant R as Rust
    participant G as Shared policy and audited git
    H->>T: stale-workdir
    T->>R: Preview stale candidates
    R-->>T: Rescue requests
    T->>R: Rescue with prior replies
    R-->>T: Next effect
    T->>G: Execute requested effect
    G-->>T: Ownership, policy or git reply
    T->>R: Apply rescue outcomes
    R->>R: Recheck freshness and remove eligible clones
    R-->>T: Summary and log events
    T-->>H: Result including failures
```

Provenance: #6236: Move the last container-only clean-up jobs to Rust;
#6235: Move VibeCoder off Deno (rules read in this run).

## Acceptance Criteria

- **partial** — The existing tests for each job pass against the Rust before
  its TypeScript is deleted. — evidence:
  `worker/deno/tests/stale_workdir_test.ts` and
  `worker/deno/tests/stale_workdir_command_test.ts` — reason: stale-workdir is
  covered; session-sweep, log-rotation and worker-log-gzip remain subsequent
  logic/test pairs in the approved sequence. Independent review not run.
- **partial** — The TypeScript logic is deleted in the same PR that switches
  to the Rust. — evidence: `worker/deno/lib/stale_workdir.ts`,
  `container/vibecoder/src/stale_workdir.rs` and
  `container/vibecoder/src/unpushed_branch_rescue.rs` — reason: completed for
  stale-workdir; the other three jobs remain subsequent pairs. Independent
  review not run.

## Standards Review

Independent review not run under the executor's no-delegation instruction.
Self-check: existing assertions retained, shared policies reused, git stays
at its audit/timeout chokepoint, no dependencies added, explicit files staged.

## Test Plan

- Retained every existing test and assertion in
  `worker/deno/tests/stale_workdir_test.ts` and
  `worker/deno/tests/stale_workdir_command_test.ts`; none dropped or replaced.
- Added heartbeat-renewal and newly-stale-without-rescue cases to the library
  suite, and failed-sweep cause reporting to the command suite. Each was
  observed failing with the base production implementation restored, and
  passing with Rust. Existing negative and positive cases retain protection
  for rescue failures, untrusted metadata, reservations and successful rescue.
- Targeted Deno run: 196 passed, including stale-workdir, volume tiers, disk
  space, volume pruning/usage, worktree cleanup, lane worktrees,
  `worker/deno/tests/vibecoder_binary_test.ts` and
  `worker/deno/tests/run_housekeeping_test.ts`.
- Rust release build, formatting, Clippy with warnings denied, and existing
  Rust suite passed (14 tests). New behavioural fixtures stay in Deno until
  the next PR, as required by the delivery sequence.
- Targeted Deno type check, lint and format passed.
- `deno task check:manifests`: 975 passed, 0 failed, 1 ignored.
- `./quality.sh < /dev/null`: passed with skipped checks. The full Deno suite
  passed; config integration was skipped (no runtime config available), and
  Checkov was skipped because neither its pinned binary nor a container
  runtime holding its pinned image was available. CI Checkov remains pending.
- Related rules checked: shared rule ownership, preservation of injected test
  seams, git timeout/audit routing, reserved work-root entries and the two-PR
  migration sequence. No prompt or coding-standard rule was changed.

- `deno task pr-summary-check`: closure, prompt scrubbing, placeholders and
  Part-of checks passed. Independent two-axis review was blocked: no independent
  Spec or Standards reviewer ran, so the summary deliberately contains no
  reviewer provenance markers, verdicts or findings. The executor's explicit
  "Do not delegate" instruction prevents running those sub-agents here.

## Merge verification

Required CI and independent review have not been observed. The other seven
increments remain outstanding; keep #6236 open. No push or PR was made by this
executor.
