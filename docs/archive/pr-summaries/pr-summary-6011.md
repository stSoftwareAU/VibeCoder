# PR summary for issues #6011, #6043, #6097, #5969 and #5961

## Summary

Closes #6011
Closes #6097
Closes #6043
Closes #5956
Closes #5884
Closes #5969
Closes #5961

The milestone and merge gates run cargo as the `agent` account. Issue #5994 gave
that account worker-held mirrors of private git dependencies, but git still
refused them:

```text
fatal: detected dubious ownership in repository at
'<clone>/.git/vibe/cargo-git-mirrors/<owner>/<repo>.git'
```

The mirror was trusted through a `GIT_CONFIG_COUNT` entry. git clears those
entries from the `upload-pack` child that serves a `file://` URL, so the trust
never arrived and cargo stopped before it compiled anything. The gate refused
every resolution, and its repair agent was shown the git error instead of the
compile error it could have fixed. The mirrors are now trusted through a file
named by `GIT_CONFIG_GLOBAL`, which git does pass on.

A second fault made #6043 give up early. When the host refused the conflict
agent for want of disk, the takeover recorded a failed attempt. Two of that
pull request's three attempts were such refusals, so its ladder ran out with the
conflict looked at once. A run stopped by the host is now cut short, like a run
the provider refused, and spends no attempt. The milestone sync shares the fix.

A third fault charged a milestone for tests that fail now and then. When a Deno
unit suite fails, the gate now runs just the named failing tests once more on
the same tree. If they fail again, nothing changes. If they pass, the tree is
still not pushed, but the refusal is recorded as `check-intermittent` and costs
the branch no attempt. The third refusal in a row still escalates.

Last, a private repository's report now says which gate step refused, in fixed
words, so the next one can be traced from the issue.

What each report came from:

- **#6011, #6097:** the mirror refusal, in one repository and milestone. The
  refused merge of #6011 was rebuilt and checked as `agent` (see Evidence).
- **#6043:** run 1 names the mirror refusal; runs 2 and 3 are the disk refusals.
- **#5956:** the same repository on 14 December, before #5994 existed. The
  default branch had just moved the private dependency to a new revision, which
  the gate could not fetch. #5994 and this change together remove the cause.
- **#5884:** a unit suite that needs a warm WASM cache, run cold. Fixed by
  PR #5943 (Issue #5785) four days after the report. No code changes here.
- **#5969:** the unit suite ran in full (about nine minutes) and failed, three
  times. The logs that name the failing tests are gone. Three sister milestones
  synced with the same default branch that day. A like refusal in the same
  repository on 18 December was rebuilt here, and its whole suite passed (5,963
  tests), so the tree was not at fault. This supports an intermittent failure
  but does not prove it for the 15 December runs.
- **#5961:** not explained. The refused merge was rebuilt with the resolution
  the fleet itself landed a day later, from the same milestone tip. It compiles,
  the delivered-fix guard is clear, and 2,375 of its 2,379 Rust tests pass here.
  Three of the other four need linters this machine lacks, and one follows a
  link to a heading that was added later. The gate accepted that sync, so
  nothing is blocked. The report did not say which step refused, which is why
  such reports now do.

## Spec

### Intent and Rationale

- The gate must judge the tree, not the account it runs as. A refusal that no
  resolution can clear holds back a whole milestone.
- A host with too little disk says nothing about a conflict, so it must not use
  up the attempts that decide whether a pull request is closed and redone.

### Essential Design Decisions

- `GIT_CONFIG_GLOBAL` is set only when the command drops to another account. The
  worker keeps its own global config, and the file includes the account's
  `~/.gitconfig`, so nothing it had is lost.
- The file names each mirror exactly. It never uses `safe.directory = *`.
- The unused `safe.directory` environment entry is removed, not kept beside the
  file.
- An intermittent failure is never a pass. It only stops being charged, so the
  gate is no weaker. More than ten failures, a file that does not load and a
  timeout are not run again.
- The step named in a private report comes from a fixed list. None of the
  refusal's own text is copied, so #4780 still holds.
- The host stop is recognised by its error type (`protectiveStopOf`), not by
  matching the message. Any other failed run is still a charged attempt.

### Undiscoverable Facts

- git's list of variables cleared for a local `upload-pack` includes
  `GIT_CONFIG_COUNT` and `GIT_CONFIG_PARAMETERS`, but not `GIT_CONFIG_GLOBAL`.
- The refused merge of #6011 also has a real compile error: a struct gained a
  field on the default branch. The gate is right to refuse it as it stands. With
  this fix the repair round sees that error and can answer it.
- Newer git (2.56.1, on the check runner) no longer refuses a fetch from another
  account's repository, so this fault needs an older git such as 2.47.3.
- Private repository names are left out of this public record.

## Evidence

The refused merge of #6011 was rebuilt from the two commits in the report, and
`runRepositoryCommand` ran `cargo check` on it as a real second account:

| Worker code | Result |
| --- | --- |
| Before | `failed to clone`, `git ... fetch` exit status 128 |
| After | every private dependency checked; one real `E0063` error reported |

For #5884, the unit test file fails with a cold WASM cache (`Requires net access
to "jsr.io:443"`) and passes, 24 of 24, once the repository's warm-up task ran.

## Test Plan

- `tests/unit_suite_recheck_5969_test.ts` (new) spawns real `deno test` runs: a
  test that fails once, one that always fails, and a file that does not load.
- `tests/milestone_gate_wedge_test.ts`: each step is named, and the repository
  never appears.
- `tests/cargo_git_mirror_trust_6011_test.ts` (new) fetches through the mirror
  with the exact environment the gate passes, with git's own switch for "another
  account owns this". The control passes the trust the old way, which git 2.47
  refuses. It was run with git 2.47.3 and 2.56.1.
- `tests/conflict_takeover_resolvers_test.ts`: a disk refusal and a memory stop
  are disrupted; any other failed run is still judged.
- `tests/milestone_sync_refusal_ladder_4328_test.ts`: a host stop joins the
  worker-ended and provider-refused cases.
- `tests/cargo_git_dependency_mirror_5994_test.ts`: the expected entries no
  longer hold the `safe.directory` pair, which never worked; the trust file is
  expected instead.
