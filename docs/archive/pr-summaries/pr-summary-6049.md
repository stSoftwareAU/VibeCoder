# PR Summary — Issue #6049: tell the verifier which checks already passed

## Summary

Closes #6049

Before a pull request is opened, the worker runs the pre-push gate and then asks
an independent verifier to review the same commit. The verifier could not see
which checks had passed. It is now told, when the worker holds a record for
exactly that commit and base. Without one, its prompt is the same as before.

This covers one producer and one reader. CI results, the agent's own runs and
the fleet reviewer are unchanged, and no gate or merge rule reads the record.

## Spec

### Intent and Rationale

- Save the verifier from repeating a check only to confirm it passed.

### Essential Design Decisions

- The digest of each record stays in the worker's memory, so a file that was
  changed or came from another run is refused.
- A result counts for a commit only if the files matched it before and after the
  gate.
- Only `passed` is offered. A cached, skipped, failed or unknown result is not.
- GitHub artifacts and attestations are not used: both ends are one worker
  process, so uploading would add permissions and prove nothing more.

### Undiscoverable Facts

- None.

## Evidence

- `check_evidence_6049_test.ts` covers another commit (as a squash gives),
  base, check set, repository and run; altered, malformed, oversized, old and
  missing records; a repeated write; masking; retention; and a store that cannot
  be written.
- In a real repository, the completion phase hands over a record that validates.
  It hands over none if a file changes during the gate, and a failed gate still
  stops the run before the verifier.
- With a record for another base, the verifier's prompt matches the prompt with
  no record.
- Repeated work saved was not measured.

## Test Plan

- [x] New tests: 9 passed
- [x] Completion phase, verifier and wiring tests
- [x] `deno fmt`, `deno lint`, type check, Markdown lint
