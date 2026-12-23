## Summary

A release now keeps the attempts recorded on every released fleet comment it can
list, instead of the canonical comment's alone. `clearHeartbeat` merges those
tallies by host and clock minute into the canonical comment. Once that write is
confirmed, it reduces the other tally carriers to pointers. Closes #5734.

## Spec

### Intent and Rationale

- `clearHeartbeat` read only the canonical comment, so attempts on another fleet
  comment were lost and two tallies disagreed.
- The issue offered "take the fullest tally" or "merge". This merges: on a
  thread that has already diverged, such as #5371, the fullest tally lacks the
  09:31 timeout, and reducing the other comment would have deleted the only
  record of it.

### Essential Design Decisions

- Other comments are reduced only after the canonical write is confirmed, only
  when an author allow-list is set, and only when they carry a released tally.
  Live comments and block-less releases are not rewritten.
- The canonical comment is the oldest released one, this host's own included.
  Skipping its own made a second clear of one release move the tally to another
  comment.
- A bare `--:-- released` attempt is now added only when the canonical comment
  is a released one and no attempt was found anywhere. Before, a host with no
  local state invented one from the live claim it was releasing.
- A tally keeps only `HH:MM`, so attempts are ordered by working back from each
  comment's `updated_at`. Attempts more than a day apart may interleave. The
  total is the larger of the biggest recorded total and the distinct attempts
  seen, so it can under-count but not double-count.
- A parsed `00:00` is held as 86400, not 0. Epoch 0 means an unknown time and
  renders as `--:--`, so an attempt released in the 00:00 UTC minute did not
  match its own copy read from a comment and was counted twice. The same change
  stops a release from rewriting an earlier `00:00` as `--:--`. A `00:00` that
  older code already rewrote that way stays unknown, so it can still count
  beside a surviving `00:00` copy.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@a8e0e236a181 — since
  2026-12-02T12:12:47Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. 8eaa704edb84 changes
  how release details are bounded; 778ef3bfde2b makes readers take the fullest
  tally but merges nothing.
- On #5371 both tallies start with `--:-- vibe-coder-70601 released`. That fits
  the invented attempt above, but the worker logs for those releases were not
  available to confirm it.
- The listing returns only the first page of comments (30), so a tally beyond it
  is still not merged: filed as #6125. Reviving or adopting a released comment
  also drops its tally before any release sees it: filed as #6126.

## Evidence

Backend only, so no screenshot. The listing's `--jq` expression was run against
the real #5371 thread and returned `updatedAt` as an ISO string for each
comment.

```mermaid
flowchart LR
    L["List fleet marker comments"] --> M["Merge released tallies<br/>and local state"]
    M --> A["Append this attempt"]
    A --> W{"Canonical write confirmed?"}
    W -->|yes| P["Reduce other tally carriers to pointers"]
    W -->|no| K["Leave their tallies in place"]
```

What a reduced comment held, and what happens to it:

| State                                                  | Outcome                                                           |
| ------------------------------------------------------ | ----------------------------------------------------------------- |
| Attempt tally                                          | Merged into the canonical comment first                           |
| Its own outcome                                        | Kept as one line on the pointer                                   |
| Diagnosis, detail, work-in-progress line, progress log | Lost, as already happens to the canonical comment on each release |

- #5371:
  `Tests that push through production code still run git push under the host's git hooks and config`,
  the thread whose two tallies the diverged test copies.
- #6125:
  `Heartbeat marker listings read only the first page of a thread's comments`
- #6126:
  `Reviving or adopting a released heartbeat comment drops its attempt tally`

## Test Plan

All new tests are in `worker/deno/tests/heartbeat_release_collapse_test.ts`. No
existing assertion changed; the fake GitHub gained `updatedAt` and a failing
PATCH.

Red on the unfixed production code, green after the fix:

- a tally on a later comment is merged into a canonical one without a tally, one
  tally remains, and `readAttemptsFromComments` returns every attempt
- the #5371 thread with two tallies merges in clock order
- tallies spanning midnight merge in time order
- a block-less release on another comment is counted and left as it is
- a second clear of one release stays on the canonical comment
- a cold host releasing a live claim invents no earlier attempt
- strangers' and live comments are neither read nor changed
- without an author allow-list, other comments are not reduced
- this host's own released comment keeps its tally when the canonical PATCH
  fails, and is reduced when it succeeds

Red before the two parsers kept `00:00` apart from an unknown time, green after:

- a `00:00` attempt survives render, parse and render, and `--:--` stays unknown
- a tally with a `00:00` attempt merges with its own parsed copy, in either
  order, without raising the total
- a `00:00` release cleared twice with different outcomes is one attempt (it
  recorded 4 attempts instead of 2)
- a release without a tally block keeps its `00:00` when merged

Green on the unfixed code too, because it never wrote to other comments:

- a failed canonical PATCH leaves the other tally in place

Unit tests of the new `mergeAttemptTallies`: no sources, evicted attempts not
counted twice, disjoint tallies, the informative text kept in either order, and
an unreadable tally keeping its total.

Results on the final code: the 30 heartbeat, self-heal, token-scope, fingerprint
and release test files pass (407 passed, 0 failed), as do `deno check` and
`deno lint` on the changed files.

The full gate was last run before the `00:00` fix and was not repeated after it:

- `./quality.sh`: FAILED on one unit test, with 40444 passed. Every other stage
  passed, except config integration and checkov, which were skipped.
- The failure is the live check in
  `worker/deno/tests/credential_isolation_5849_test.ts`:
  `PermissionDenied: Permission denied (os error 13): lstat '/home/vibe/.vibe-coder/credentials/gh'`.
  It fails the same way on unmodified `main` in this container.
- That failure stopped the gate before its serial test pass, so the pass was run
  separately: 1020 passed, 0 failed, 2 ignored.

Not checked: a release against live GitHub.
