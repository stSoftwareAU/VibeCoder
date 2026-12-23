## Summary

The optional live probe in `worker/deno/tests/credential_isolation_5849_test.ts`
failed `./quality.sh` inside agent runs. The agent's credential mask hides the
credential root, so `Deno.lstat` of a mount threw `PermissionDenied`. The probe
now counts a mount or file the account is denied access to as not readable. Any
other error still fails the test. Closes #6082.

Only the test file changed; no production code did.

## Spec

### Intent and Rationale

- A denied mount is the isolation outcome the probe looks for, so it must not
  fail the gate in every agent run on a fleet host
- Only `Deno.errors.PermissionDenied` is caught, so `NotFound`, a Deno sandbox
  `NotCapable` and every other error still fail the probe

### Essential Design Decisions

- The probe's per-mount body moved into `ownReadableFiles`, so the live test and
  the new fixture tests run the same code
- Denial is handled at three points: `lstat` of the mount, listing it, and
  `lstat` of one entry (which leaves out that entry only)
- The live test's positive control compared the uid with `undefined`, but
  `resolveOwnUid()` returns `null` when it cannot tell, so the control could
  never fail. It now compares with `null`

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@b2bd9f99574b — since
  2026-12-22T06:05:19Z (issue opened). The worker's check was unverified, so the
  commits API was queried for the test file and `INTENT.md`: neither has a
  commit on `main` since then. Classification: **actionable**
- In this agent run `/home/vibe/.vibe-coder/credentials` is a mode-000 tmpfs
  over the virtiofs credential mounts, which stay listed in `/proc/self/mounts`
- An earlier attempt was stopped before the push by an intermittent failure in
  `worker/deno/tests/callback_conformance_test.ts`, which this PR does not
  touch. It passed in the final gate run and is tracked in #6143

## Evidence

Test-only change with no UI. Before the fix, on this host:

```text
error: PermissionDenied: Permission denied (os error 13): lstat '/home/vibe/.vibe-coder/credentials/gh'
FAILED | 6 passed | 1 failed | 2 ignored
```

After the fix the live probe runs in the same agent run and passes: 9 passed, 0
failed, 2 ignored.

- #5879: Isolate each LLM run with a single-repository GitHub App token and
  automatic renewal
- #6143: callback_conformance test fails intermittently under the parallel unit
  run (hook recorded as spawn_failed), and the report hides the spawn error

## Test Plan

- Added
  `Issue #6082: a credential mount the account is denied counts as not readable`
  in `worker/deno/tests/credential_isolation_5849_test.ts`. Its fixture covers a
  mode-000 parent, a mode-000 mount and a mount whose entries can be listed but
  not `lstat`ed. The controls are the same files with nothing denied, as a
  directory mount and as a single-file mount. With the original throwing
  behaviour it failed on `PermissionDenied`; it passes now
- Added
  `Issue #6082: a credential mount that fails for another reason still fails the probe`
  in the same file. It expects `NotFound` for a missing mount, and passes with
  and without the fix because it pins behaviour that must not change
- Edited the live test
  `the credential files mounted in the running container belong to the coding agent's account`:
  its R9 and R11 assertions are unchanged, and its uid control is stricter
- Both new tests are skipped on Windows and for uid 0, where file modes deny
  nothing
- `./quality.sh`: passed on this branch, with only this summary edited
  afterwards. `checkov` and `config integration` were skipped

Not checked: the integration suites, which the local gate leaves to CI, and the
two other live tests in the file, which this container cannot run.
