## Summary

A finished run whose pre-push gate blocked the push, and whose recovery turn the
host-disk floor then refused, is now parked as `host_disk` instead of failing as
`internal_error`. Its commits and the gate's output are kept on the issue branch
for the next claim. Closes #6086.

## Spec

### Intent and Rationale

- The execute phase and the quality gate already park this way (Issues #5077 and
  #5739). `releaseHostDiskPark` moved from the quality gate to
  `run_wip_preservation.ts`, and the completion phase now calls it too.
- The other completion-phase disk stops were checked. The security-fix gate's
  recovery turn and the security-fix discrimination had the same fault and now
  park. The summary, screenshot and body-length turns already raise the pull
  request when their turn is refused, so they are unchanged.

### Essential Design Decisions

- The gate's output goes into the handover note, which the next run's prompt
  already reads. `Known blockers` moved above the commit and file lists, so the
  prompt's length cut cannot remove it.
- Commits blocked by the gate's secret scan are not pushed. The run still parks,
  and the release comment says that the commits are only in the local clone.
- The `host_disk` diagnosis no longer says that the work is on the issue branch.
  The release comment's work-in-progress line says so when a push landed.
- Commits held back by a gate are pushed even when the handover note cannot be
  written, which a full disk can cause.
- A real disk-full error (`ENOSPC`) is still `internal_error`.

### Undiscoverable Facts

None.

## Evidence

Worker-only change, so no screenshot. Manual sections read and updated: the
host-disk park in `docs/CONTAINER.md` and `docs/TROUBLESHOOTING.md`, and
"`pre_push_gate` is its own failure category" in `docs/INTERNALS.md`.

## Reproduction

- **symptom** — a refused pre-push recovery turn ended the run as
  `no_pr:internal_error:completion` with the finished commits unpushed.
- **status** — `verified` — with the two completion-phase callers restored to
  `main`, four of the new tests fail with `internal_error` where `host_disk` is
  expected. All pass with the fix.
- **regression test** —
  `worker/deno/tests/completion_host_disk_park_6086_test.ts::completion #6086 - a pre-push recovery turn refused at the disk floor parks the run with its commits and the gate's output on the branch`

## Test Plan

- New `worker/deno/tests/completion_host_disk_park_6086_test.ts` drives the
  completion phase over a real remote and clone, through to the run outcome,
  retry ladder, callback and label handling. It also covers a failed handover
  write, a secret-scan block, the security-fix turn, and a gate block with
  enough disk, which still fails as `pre_push_gate`.
- `worker/deno/tests/completion_phase_pre_push_gate_3689_test.ts`: the refused
  turn now returns the typed error the runner returns, and the expected category
  changed from `internal_error` to `host_disk`, as the issue asks.
- `worker/deno/tests/completion_phase_security_gate_test.ts` and
  `worker/deno/tests/pre_push_gate_gitleaks_5430_test.ts` cover the
  discrimination park and the typed secret finding.
- `./quality.sh` was not run locally; CI does the wide run.
