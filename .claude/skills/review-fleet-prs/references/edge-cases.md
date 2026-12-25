# Edge cases

## Dependabot PRs

Each gate pass also looks after open Dependabot PRs into a default branch,
with no model involved (`scripts/dependabot.ts`):

- **Behind and approved by the reviewer at its head:** requests GitHub's
  `update-branch`, once per head. On a strict base without a merge queue it
  is requested only after the shared readiness policy confirms an open,
  non-draft, armed, mergeable PR and passing required checks on its verified
  head and test merge, and shared per-base ownership serialises refreshes
  across hosts and lanes. On any other base the request also follows when the
  merge routing below finds the head behind, which GitHub's merge state does
  not report there. An unapproved or draft PR gets no update. The
  post-approval path uses the same guarded request as the gate.
- **Conflicting:** posts no comment and makes no push; reports
  `<repo>#<n> conflicting, waiting on Dependabot`. Once another actor updates
  a Dependabot branch, Dependabot stops its own updates. If that branch later
  conflicts, a human must close or recreate the PR; the gate still waits.
- **Approved at its head and not yet armed:** goes through the worker's merge
  routing (`enableAutoMerge`), squashing where the repo allows it. A base with
  strict required checks or a merge queue gets native auto-merge
  (`<repo>#<n> auto-merge armed (<method>)`). Any other base gets the gated
  direct merge, pinned to the head: only when green, settled, level with the
  base and with no standing request for changes
  (`<repo>#<n> merged directly (<method>)`). The reviewer's approval counts
  there as the approval from outside the fleet; other fleet logins' do not. A
  hold is logged with its reason, with no upkeep line (except a behind head,
  which yields the branch-update line), and read again on the next pass. An
  arming the reviewer made on a base that takes the gated merge is disarmed
  first, so the PR takes this route (Issue #5693). A repository with auto-merge
  switched off is excluded: its Dependabot PRs are neither armed nor merged.

Dependabot PRs are still reviewed like any other; this upkeep only
gets an approved one merged. The pass reports what it did in `upkeep`. A
failed upkeep action is reported there as `<repo>#<n> auto-merge failed:
<first line of the error>` (or `branch update failed: ...`), logged, and does not
stop the pass. A request refusal is remembered for that head; an unreadable
readiness result remains retryable and is checked again on a later pass.
Successful updates report `<repo>#<n> branch update requested`. No upkeep
path posts a Dependabot command, and the old rebase-request cache is unused.

## Approved fleet PRs that are behind

Each gate pass also brings up to date any **fleet** PR that is approved at its
head commit (by any host or by hand) but `BEHIND` its base
(`scripts/branch_update.ts`): it asks GitHub to merge the base in once per
head, with `expected_head_sha` set to the approved head so a push the fleet
made meanwhile makes GitHub refuse rather than update a head nobody
reviewed. Before the request the PR is checked against fixes its base
delivered (Issue #5691): a PR is trial-merged first in a temporary clone
(no push) unless it is independent of what its base delivered (one side changed
only prose, lockfiles or `docs/`), since a different file name does not show that
a clean merge cannot restore an obsolete value through a consumer in a
differently named file (the base changed `src/budget.ts`, the PR adds
`src/replay.ts`); the PR is refreshed only if the trial clears, and an
independent PR is refreshed with no trial. The upkeep
line is `<repo>#<n> branch update requested`; a refusal is
`branch update failed: ...`, and a held PR reads
`branch update held for the delivered-fix check: branch refresh held (Issue #5691): ...`;
both are logged and not retried at that head. A held PR is recorded at that
head only when the trial ran and was refused (a guard finding or a conflicting
merge). A trial that could not run (a clone, fetch or git failure, a merge that
failed without conflicting, or a delivered-fix guard that could not run) and a
PR whose view could not be read, lacked its branch name or head commit, or whose base or head moved before the delivered-fix check ("PR base or head changed before the delivered-fix check") are skipped:
logged as `branch refresh skipped`, with no upkeep line, and tried again on the
next pass. An
unapproved PR is left as it is: it is reviewed first, and `scripts/post.ts`
brings it up to date after the approval ([SKILL.md](../SKILL.md) rule 9).
Both paths share `branch-update.json` and the per-action failures in
`dependabot-failed.json` through `scripts/upkeep_memory.ts`; a successful or
refused post update therefore also suppresses a same-head gate request, and
vice versa. Existing entries retain their shape and other PR/action entries
are preserved. A cross-process PR lock spans the cache check, update and
persistence; per-file locks and atomic entry merges preserve parallel posts.
A PR-lock timeout is reported without caching an unsent request, and other
PRs continue. A persistence failure after an API request still fails loud.

## Version-only re-bumps

The own-diff comparison skips a sent-back PR as `awaiting-fix` when each
file still matches, apart from files that left the own diff and absorbed hunks
(see below). A held PR is compared the same way on its strict path, with the
rules in [Awaiting-owner](#awaiting-owner). In a file no earlier finding names,
the added and removed lines must match, in the same order, with the same number
of hunks unless a base merge absorbed hunks (see the absorbed-hunks paragraph
below). Hunk headers
and unchanged context lines are ignored there, so a base merge that only moves
the context around a CHANGELOG entry still awaits the fix. In a file an
earlier finding names, or in any file when the findings for the exact
sent-back head are missing, the context lines must match as well (only hunk
headers are ignored), because the fix may be moving the PR's own line relative
to its context, for example a CHANGELOG entry from under a released heading to
above it. A base merge that moves context in such a file gets a fresh review.

The version exception applies when the patches differ only by a strict version
increment. Both patches have the same number of hunks. In each patch, one hunk
is a complete hunk replacing one version line with a higher version, every
other hunk matches as the file's other-lines rules say, and exactly one hunk
pair differs. The line may be a bare version, a JSON `"version": "..."` key
(with an optional trailing comma), or a TOML `version = "..."` key. The hunk
may include unchanged context, but its declared line counts must match and it
must contain exactly one removed line immediately followed by one added line.
The two lines must be identical apart from the version token, including spacing
and punctuation. This covers a workflow bump committed separately or in a
base-merge resolution. Every other file must still match under the rules
above, the absorbed-hunks allowance included (a file that left the own diff
follows the drop rule below): on its remaining added and removed lines, and
also on its context lines in a file an earlier finding names (or any file when
the findings are unknown).

The numeric core has two to four components; each replacement keeps the same
component count and increases the first differing component. A prerelease or
build suffix may accompany a numeric increase. Suffix-only changes, equal or
decreasing versions, an extra hunk that differs, a second differing version
hunk, a different hunk count, extra changed lines inside the version hunk,
newline markers, renames and missing or malformed patches get a fresh review.
An extra hunk identical at both heads does not force a fresh review. A
dependency pin or a value on any key other than `version` that differs between
the heads is still reviewed: only a version hunk may use the exception. No
prerelease precedence is inferred.

The exception also needs the logged findings from this PR's exact sent-back
head. A finding naming the version file (including a qualified path) forces a
fresh review, since the version change could address it. If those findings
are unavailable, including a review from another host absent from the local
log, the version exception does not apply. Exact unchanged patches retain
their existing skip behaviour.

A file that leaves the own diff, present in the sent-back head's own diff but
absent from the new head's because a base merge absorbed an equivalent edit,
does not force a fresh review when the findings for the exact sent-back head
are known, number at least one, and none names that file (a qualified path
counts, as in the version exception). A dropped file that an earlier finding
names gets a fresh review, since the drop could be its fix. A file present only
at the new head always gets a fresh review, and so does a sent-back listing
that reaches the 300-file cap, since a truncated sent-back listing could hide or
invent a drop. A new-head listing at the cap needs no rule of its own: it
necessarily has a file the sent-back listing lacks, which gets a fresh review.

A base merge can also absorb one or more hunks of a file the PR still changes
elsewhere, because the base gained the same edit. Those hunks may then be
missing from the new head's patch, but only when the logged findings for the
exact sent-back head are known, number at least one, and none names the file (a
qualified path counts, as does a structured earlier-review gap that names it).
Then every hunk still present at the new head must appear in the sent-back
patch, in the same order, with identical added and removed lines. A hunk present
only at the new head, or a remaining hunk whose changed lines differ, gets a
fresh review; the version exception still needs the same hunk count. A file an
earlier finding names, and any file when the findings are missing or empty, gets
no such allowance: its whole patch must match as before.

A file with no patch at either head (GitHub omits the patch of a binary file,
and of a text file whose diff is too large) counts as unchanged when it is
`added` at both heads with the same blob sha, or when it is `modified` at both
heads with the same rename source, the same non-empty head blob sha, and the
same base-side blob at both merge bases. The merge bases come from the
`merge_base_commit` of the two `compare/{base}...` responses. When they are the
same commit nothing more is read; otherwise the file's blob at each is read
through the contents API (`repos/{repo}/contents/{path}?ref={mergeBase}`), which
must return a `type: "file"` entry with a `sha`. This holds whatever the
findings, including a file an earlier finding names, unknown or empty findings,
and the held (`awaiting-owner`) strict path. A patch on only one side, a missing
or differing head sha, a differing status, a missing merge base, a differing
base blob, or a failed or non-file contents read gets a fresh review. So does a
patch-less modified file in a Dependabot re-cut, which keeps its strict path.

A Dependabot re-cut is the one force-push that can keep a sent-back PR
`awaiting-fix` (`ownDiffUnchanged` in `scripts/gate.ts`). Dependabot never
merges the base into its PRs; it force-pushes a fresh commit with the same
change, so the compare status `compare/{since}...{head}` reports `diverged`
rather than `ahead`. The skip applies only when all of these hold: the gate
entry's kind is `dependabot`; the compare status is `diverged`; every commit in
`compare/{base}...{head}` (the complete list) has author login
`dependabot[bot]`; the logged findings for the exact sent-back head are known,
number at least one, and each original finding names a file in the sent-back
own diff, including originals carried by structured earlier-review gaps (a
commit-message, history or metadata finding, or unknown or missing findings,
or a text-only gap gets a fresh review); and the two own diffs match on the
strict path for every file, with `normalisePatch` equality including context
lines, no version
exception, no file dropped or added, and a sent-back listing under the 300-file
cap. A re-cut that changes the own diff (for example a newer version), a head
with any non-Dependabot commit (a fleet fix pushed on top), and any other
force-push get a fresh review. The exception cannot approve anything:
`awaiting-fix` applies only while the latest review requests changes, and
GitHub keeps that request in force across a force-push. The held path
([Awaiting-owner](#awaiting-owner)) is unaffected: a hold has no findings, so
the re-cut exception never applies there.

## Awaiting-owner

A PR held for the owner (rule 4 of [SKILL.md](../SKILL.md)) gets a
comment-only review, and the skill counts that hold as its own review. The gate
skips such a PR as `awaiting-owner`, instead of reviewing it again, only when
all three hold:

- the skill's latest counted review is that hold, at an earlier commit;
- this host's `log.jsonl` has a `held` record for that commit made under the
  current `HOLD_POLICY_VERSION`, which is 2 (in `scripts/review_log.ts`). The
  version of a hold is read from its hold marker `<!-- vibe-hold-policy v=N -->`
  on a line of its own in the review body (a marker quoted in prose does not
  count); a held review whose body lacks the marker counts as version 1. A hold
  under an older version is not a review at its head, so the PR is reviewed
  afresh once even when its head is unchanged;
- `ownDiffUnchanged` confirms the PR's own diff is unchanged since the hold.

A hold has no findings, so the comparison takes its strict path: context lines
must match, and a file that left the own diff means a fresh review. The version
exception does not apply, since it needs logged findings.

A fresh review, not a skip, follows when there is no `held` record for the hold
on this host (for example a hold posted from another host), when the record was
made under an older policy version, or when the own diff changed at all, such
as a fix commit or a conflict resolution.

The comparison covers only the PR's own diff. Unchanged own-diff text does not
prove that a base dependency did not change. The skip is the same own-diff
comparison used for send-backs. The reassessment triggers are a change to the
own diff, and the hold policy version: `HOLD_POLICY_VERSION` is 2, so each
existing hold made under version 1 is reassessed once, even when the head is
unchanged. A new policy is a reason to reassess, not automatic approval. The
reviewer removes only its own obsolete `needs-human` label, and only after a
successful fresh assessment; an independent human or security hold is
preserved.
