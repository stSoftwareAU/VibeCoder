# PR Summary — Issue #5700

## Summary

When the in-container pre-push gate blocks a babysitter repair, the stored
repair evidence line now keeps the gate's own bounded message instead of 300
characters of the two fixed preambles, so the failed-test summary reaches the
next attempt's prompt and the handoff comment. Every other reply keeps the
existing 300-character line, and the five-line limit and redaction are
unchanged. Closes #5700.

## Spec

### Intent and Rationale

- The host preamble ("agent did not report that its fix was ready; … Untrusted
  agent explanation: "), the gate marker and headline, and the pre-flight BLOCK
  sentence used up the 300-character line before the cause, so no stored line
  named a failing test.
- The issue's simplest correction was taken: drop the two fixed preambles and
  store the gate's message, which `withholdReady` already redacts and bounds to
  1,500 characters. No new gate, check, retry rule or handoff condition.

### Essential Design Decisions

- The gate marker is read only at its anchored position: right after the host's
  `NO_READY_EXPLANATION_PREFIX`, at the start of the reply, through
  `gateBlockedReason` in `worker/deno/lib/babysitter_tree_gate.ts`, the module
  that owns the marker format. Agent text quoting the marker later in the reply
  is still cut to 300 characters. The container already neutralises the marker
  in agent text, so only the gate can write it at the start of the reply.
- The host preamble is one exported constant, `NO_READY_EXPLANATION_PREFIX`,
  used by both the `BabysitterNeedsHuman` throw and `appendEvidence`. The thrown
  message is byte-for-byte unchanged.
- A gate-blocked line can be up to about 1,560 characters, so five lines add up
  to roughly 8 KB to the repair prompt and the handoff comment. That is well
  under GitHub's comment limit, and it is the price of keeping the cause.
- Item 3 of the issue's proposed correction ("Once a handoff names the failing
  check, fix that check where it lives …") is not in this change. The issue
  calls it "a second change", which depends on handoffs recorded after this fix
  is deployed. No such handoff exists yet, so nothing names a check to fix.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@72b28a761eb3 — since
  2026-12-01T06:15:18Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The one overlapping
  commit, `c8fe5b1c696e` (#5704, the babysitter token for same-owner cargo git
  dependencies), touches `fleet_pr_babysitter.ts` but not the evidence path. Its
  patch has no evidence, `appendEvidence` or explanation lines. A `gh api`
  re-list of commits to that file since the issue opened returned only that
  commit.
- Which check inside `deno task test:unit` fails in the repair container is
  still unknown. This change makes the record show it next time.
- An earlier attempt of this issue was parked by the host-disk guard after
  committing the code change. This run resumed from that commit.

## Evidence

Backend-only change: no UI files are touched.

```mermaid
flowchart LR
    G["runPreFlightGate<br/>BLOCK + Failed tests (N)"] --> W["withholdReady<br/>[marker] pre-push checks failed: …"]
    W --> H["host throw<br/>NO_READY_EXPLANATION_PREFIX + reply"]
    H --> A{"appendEvidence:<br/>gateBlockedReason at the anchored start?"}
    A -- yes --> K["line = gate's bounded message<br/>(names the failed test)"]
    A -- no --> C["line = first 300 chars"]
    K --> P["next repair prompt + handoff comment"]
    C --> P
```

- `worker/deno/tests/babysitter_fix_orchestration_test.ts::evidence is redacted, bounded and keeps the newest lines`
  is extended. It builds the reply from the real producers (`runPreFlightGate`
  with deno's failure output and `denoTestFailureSummary`, then `withholdReady`,
  behind the host prefix) and asserts that the stored line names
  `slow budget case => ./tests/budget_5700_test.ts:12:6` and `Failed tests (1)`,
  carries neither the marker nor the host preamble, and stays under 1,600
  characters.
- `worker/deno/tests/babysitter_fix_orchestration_test.ts::a gate-withheld reply's failed test reaches the stored evidence and the next repair prompt (Issue #5700)`
  drives the real `fix` path twice through the babysitter harness. It asserts
  that the stored retry record names the failed test and that the next repair
  prompt carries it in the fenced prior evidence.
- `docs/workflows/fleet-pr-babysitter.md` now says each evidence line keeps 300
  characters, except a gate-withheld reply, which keeps the gate's bounded
  message.
- Issue numbers this diff cites as provenance: #5700: Babysitter repair evidence
  is cut off before the gate names the failing test, so blocked
  `deno task test:unit` repairs repeat blind and end in a human handoff.

## Test Plan

- Red against the unfixed code: with the base `appendEvidence`, the extended
  evidence test failed at `assertStringIncludes(gateLine, "Failed tests (1)")`.
  The stored line ended "… failed with exit code 1. Fix the failure and retry —
  the commit a". The new harness test failed on the stored evidence the same
  way. This was observed with the host prefix defined locally, because the base
  module does not export the constant. As committed, the test file fails to load
  on base with "does not provide an export named 'NO_READY_EXPLANATION_PREFIX'".
- Negative controls in the extended test, both still cut to under 360
  characters:
  - Agent text under the host prefix that only mentions "pre-push checks
    failed:".
  - A reply whose `[BABYSITTER_GATE_BLOCKED]` marker is not at the start.
- The existing assertions in the extended test are unchanged: five newest lines,
  the newest kept, ordinary lines under 360 characters, and a token redacted.
  The test became `async` only to await the real gate producer. No assertion was
  removed.
- `deno task test:unit tests/babysitter_fix_orchestration_test.ts tests/babysitter_tree_gate_test.ts < /dev/null`
  at head `9f783d675`: `ok | 146 passed | 0 failed`.
- `./quality.sh < /dev/null` at head `9f783d675`: exit 0, "Result: PASSED (with
  skipped checks)". Checkov was skipped, as it is on this host.
