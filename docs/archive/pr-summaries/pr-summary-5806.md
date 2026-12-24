## Summary

When the milestone sync's resolution agent fell short, the worker recorded only
"the conflict resolver declined", and it threw away every file an incomplete run
had already settled. Now a charged decline names its cause in parentheses, and
an incomplete run gets one continuation run over the paths it left before the
attempt is declined. Closes #5806.

## Spec

### Intent and Rationale

- The fallback record in #5806 could not be acted on: a timeout, a turn-limit
  stop, a crash, leftover files and a refused staging all read the same. The
  triage comment asked for redacted failure reasons, so the reason now carries
  one of nine fixed phrases, as the merge gate's refusals already do (#5162).
- On the base code a run that settled some files and stopped had its merge
  aborted, and each of the three attempts started from nothing. The continuation
  keeps the settled files and hands over only the rest.

### Essential Design Decisions

- One continuation, in the same clone and attempt, and only when the first run
  settled at least one path or its CLI exited non-zero for something other than
  a provider outage. A run that settled nothing and exited normally, timed out
  or returned an error gets none.
- A continuation draws on what is left of the agent grant and is refused below
  the 120 s floor a gate repair already has. Charging policy is unchanged: a
  worker-ended run or a provider outage is still not charged, in either run.
- The phrases hold no path or tool output, so they are safe in the public record
  of a private source. The ledger reason changes shape: the bare form older
  workers persisted is still read, and both forms climb the recovery ladder.
- The conflict takeover climbs the same ladder, so it gets the continuation too.
  The PR merge-conflict lane does not use this ladder and is unchanged.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@5578917b43f7 — since
  2026-12-06T08:33:33Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- What stopped the nine listed runs is still unknown. This host's worker logs
  name none of the seven listed hosts and, back to 21 December, hold no charged
  resolver decline. No link between those runs and the discarded-work defect is
  claimed; the next decline will name its own cause.
- A decline now files under a title that includes its cause, so later fallbacks
  open or join a record per cause instead of adding comments to #5806.

## Evidence

Backend only; no UI file is touched.

```mermaid
flowchart TD
    A[Agent run] --> B{All paths settled?}
    B -- yes --> S[Stage, commit, resolution gate]
    B -- "no: some settled, or cut short" --> C[One continuation run over the leftovers]
    B -- "no: nothing settled, clean exit" --> D[Declined, cause named]
    A -- timeout or error --> D
    A -- worker ended it or provider outage --> E[Disrupted, not charged]
    C -- settled --> S
    C -- still incomplete, refused or failed --> D
    C -- worker ended it or provider outage --> E
```

Run against the base branch's production code, the new two-file sync test failed
with:

```text
Refusing to resolve the merge of 'main' into 'milestone/5806': 2 of 2 conflicted
file(s) need a human — … lib/a.ts: agent: it left 1 path(s) unmerged: lib/b.ts
```

and the reason check failed with `the conflict resolver declined` where
`the conflict resolver declined (the agent left files unresolved)` was expected.

## Reproduction

- **symptom** — a milestone conflict fell back after three agent runs, each
  recorded only as "the conflict resolver declined"
- **status** — `partial` — reason: a synthetic two-file conflict reproduces the
  unnamed cause and the discarded work, red on base and green after; the private
  runs in the issue could not be replayed and their logs are not on this host
- **regression test** —
  `worker/deno/tests/conflict_resolver_decline_cause_5806_test.ts::syncMilestoneBranchWithDefault - a continuation run finishes what the first left, and both resolutions land (Issue #5806)`

## Test Plan

- `worker/deno/tests/conflict_resolver_decline_cause_5806_test.ts` (new, real
  git, stubbed agent): the continuation lands both files through the real sync;
  an unfinished conflict gives the named cause in the ledger reason and the
  fallback title, with the branch back at its pre-merge commit.
- Branch outcomes in the same file: no continuation when nothing settled; one,
  not two, after a turn-limit stop; a continuation refused for budget keeps the
  first cause; one the worker ended is `disrupted`. Each of the nine causes has
  a literal phrase and is produced by a ladder run; no agent, a worker-ended
  run, a finish deadline and a provider outage give no cause. Bare and
  cause-carrying ledger reasons both reach the roll-back rung, and a reason that
  only quotes the words does not.
- `worker/deno/tests/conflict_takeover_resolvers_test.ts`: a takeover gets the
  continuation and pushes both resolutions.
- `worker/deno/tests/milestone_gate_repair_prompt_test.ts`: a continuation gets
  the rest of the grant and is refused under the floor, on a used and on a fresh
  binding.
- `worker/deno/tests/merge_conflict_agent_test.ts`: a turn-limit exit
  (classified by the real Claude output adapter), another non-zero exit, a clean
  exit, and the three timeout kinds.
- The edits to those three existing files only add tests. In
  `worker/deno/tests/git_guard_shim_test.ts` one test now writes its shim with
  `writeExecutableScript` (#6143), because a "Text file busy" race in it blocked
  the push; its assertions are unchanged. No existing expectation changed.
- `./quality.sh`: passed, with `config integration` and `checkov` skipped
  because their tools or config are not on this host.
- Not checked: a live agent run on a real milestone conflict.
