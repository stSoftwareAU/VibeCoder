## Summary

A blocked `deno task test:unit` now leaves its cause in the stored record on
both paths: the worker's own push and the babysitter's repair.

- **Shared producer** (`runPreFlightGate` in
  `worker/deno/lib/pre_flight_gate.ts`): for a `deno task` or `deno test`
  command, the BLOCK message leaves out the dot reporter's progress lines and
  Deno's echo of the named task, which quoted every selected test file after the
  suite's closing lines. The error's `output` stays raw, so the failed-test
  summary and the base comparison read what they read before.
- **Babysitter** (`boundedMessage` in
  `worker/deno/lib/babysitter_tree_gate.ts`): a message over 1,500 characters is
  cut to a head and a tail with the existing `redactedHeadTail`, not to its
  first 1,500 characters.
- **Worker push** (`capGateText` and the completion phase): no code change.
  Their 2,000 + 2,000 character cut now ends in the suite's closing lines.

What the gate blocks, its retries and auto-merge are unchanged. Closes #5729.

## Spec

### Intent and Rationale

- A run that fails only the unit-test time budget names no failed test, and its
  `FAIL: every test in …` lines come last on stdout. The echo on stderr followed
  them, so the worker's tail was file names; the babysitter kept no tail.
- Filtering at the producer fixes both consumers, and the agent's own pre-push
  hook, in one place.

### Essential Design Decisions

- Only the first stderr line that starts `Task <name>` for the task in the
  command is dropped. Later look-alikes, other tasks' lines, indented `.` lines
  and every non-Deno command's output are kept.
- The babysitter budget stays 1,500 characters: 897 head, 600 tail and the
  elision mark. That sum lets `withholdReady` bound the message a second time,
  and `gateBlockedReason` read it back, without cutting it again.
- A failed-test summary longer than the head is still cut there. Deno repeats
  the failed names under FAILURES near the end of its output.
- When the message is shorter than 1,500 characters, the stored line continues
  into the agent's own reply, as before. Shorter messages are now more common.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@a8e0e236a181 — since
  2026-12-02T08:38:54Z (issue opened) — 14 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE. Classification: **actionable**. The two
  files it could not place, `worker/deno/lib/deno_test_baseline.ts` and
  `worker/deno/tests/pre_push_gate_test.ts`, were checked through the API: no
  listed commit changes how the message is built or cut.
- The echo, which #5784 could not reproduce, was observed with Deno 2.9.9: it is
  one line, first on stderr, with every argument quoted. Without a terminal the
  dot reporter prints one mark per line.
- What failed in the runs the issue lists is still unknown; those records are
  already cut.

## Evidence

Backend only, so no screenshot. Real `deno task test:unit` with 400 file
arguments, 3,000 passing tests and a closing `FAIL:` line, run through the real
runner in a throwaway project:

| Code              | Raw output   | BLOCK message | Cause in worker cut | Cause in babysitter line |
| ----------------- | ------------ | ------------- | ------------------- | ------------------------ |
| base `a8e0e236a1` | 71,589 chars | 71,755 chars  | no                  | no                       |
| this branch       | 71,589 chars | 371 chars     | yes                 | yes                      |

```mermaid
flowchart LR
    R["check output<br/>(stdout + stderr)"] --> O["error.output<br/>raw, for base comparison"]
    R --> F["drop dot lines<br/>and task echo"]
    F --> M["BLOCK sentence<br/>+ failed-test summary<br/>+ shown output"]
    M --> W["worker push<br/>2,000 head + 2,000 tail"]
    M --> B["babysitter<br/>897 head + 600 tail"]
    B --> E["stored evidence,<br/>next prompt, handoff"]
```

## Test Plan

The new and extended tests were run against the unfixed code first. Those marked
"red first" failed there and pass now.

- `worker/deno/tests/pre_flight_gate_test.ts` (20 passed): dot lines and the
  echo are left out while `output` stays raw (red first); look-alikes are kept,
  including 100,000 dots ending in `x` (red first); `deno test` drops dots but
  keeps a `Task` line (red first); timeout and not-started blocks are filtered
  too (red first); a non-Deno command is shown whole (control).
- `worker/deno/tests/pre_push_gate_test.ts` (224 passed): the #5113 test now
  uses the real output shape and a second case that names no failed test. Both
  assert the closing budget line survives the worker's cut (red first).
- `worker/deno/tests/babysitter_tree_gate_test.ts` (70 passed): a long message
  keeps its head and end, redacted, and a second bounding changes nothing (red
  first); a message of exactly 1,500 characters is kept whole (control).
- `worker/deno/tests/babysitter_fix_orchestration_test.ts` (80 passed): a reply
  that names no failed test keeps the closing line in `appendEvidence`, in the
  stored record and in the next repair prompt (both red first).

**Edited existing test.** The #5113 test keeps every assertion it made. Only its
fixture changed, because the old one put typed filler on stderr with no echo,
which #5784 asked to replace. `gateWithheldReply` gained optional arguments; its
defaults are the old values.

**Quality gate.** `./quality.sh` ran on the final code and reported FAILED on
one test out of 40,439: `worker/deno/tests/credential_isolation_5849_test.ts`,
`PermissionDenied: … lstat '/home/vibe/.vibe-coder/credentials/gh'`. That live
probe fails inside agent runs whatever the diff, and is tracked by the open
#6082. Every other stage passed, except `config integration` and `checkov`,
which were skipped. The failure stopped the serial unit pass, so it was run on
its own with `deno task test:unit --serial-only`: passed.

**Not done.** No live babysitter repair or worker push was run. #5728 (two named
tests) is separate and untouched.
