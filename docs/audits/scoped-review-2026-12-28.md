# Scoped PR review: 28 December 2026 observation

The available evidence does **not establish that scoped review reduced rework
without missed material defects**. This is an observational, single-host
collection of public VibeCoder PR candidates, not a verified fleet treatment
comparison. The before period is contaminated: reviews are counted to the
cutoff, and 16 of the before PRs' 20 review rounds, including one of its two
send-backs, came after that period ended on 22 December; six of them, that
send-back included, came after PR #6057 merged. So the comparison of send-backs,
2/15 before-period PRs against 2/28 after-period PRs, mixes review regimes. The
after-period PRs also had eight change-request rounds versus two before. Actual
reviewer/brief revisions, finding adjudications and equivalent regression
follow-up are missing. A lower merge time cannot settle the question. Among
fleet-authored PRs alone, the counts are 2/12 before and 2/14 after.

## Protocol and revision evidence

The committed [protocol](../evidence/review-study-6265/protocol.json) fixed
these UTC boundaries before collection and outcome analysis. PR creation selects
the cohort; windows are half-open. Events are included through the observation
cutoff. A PR created before rollout can therefore be reviewed during the
transition, and `inPeriod` in the report counts only reviews made before the
PR's own period ended. Size is additions plus deletions: small ≤100 lines,
medium 101–500, large >500. Repository, task type, size and recorded reviewer
pins define separate strata; unknown values are retained rather than guessed.

| Period | Start inclusive | End exclusive |
| --- | --- | --- |
| Before | 2026-12-20 00:00Z | 2026-12-22 00:00Z |
| Transition, excluded from before/after comparison | 2026-12-22 00:00Z | 2026-12-25 00:00Z |
| After | 2026-12-25 00:00Z | 2026-12-27 00:00Z |

The observation cutoff is **2026-12-28 00:00Z**. Collection began at
2026-12-28 18:39:04.886Z. GitHub is a retrospective source; review dismissals
can obscure original states and a force-push can remove earlier commits.
Counts describe observable history, not guaranteed complete historical state.

Read-only `gh pr view` and commit API reads established the following **code
acceptance**, separately from deployment:

| Change | Accepted revision | Merged UTC |
| --- | --- | --- |
| Scoped review, PR #6057 | `3191c138c09ffc1a47b55ae1678b0236bc27d83c` | 22 Dec 01:23:46 |
| Reviewer model/default changes, PR #6068 | `15afa394bccfb1c11a9cbc3ab090cf09d17e942a` | 22 Dec 01:44:09 |
| Structured finding identity, issue #6137 / PR #6150 | `d1a1cd9b3bea25361e8567150f67f38102e3318f` | 24 Dec 01:47:56 |
| Blocked settlement reporting, issue #6108 / PR #6177 | `c3675d26db75a913e3b139a00ccf29a4a063682f` | 24 Dec 23:23:56 |

PR #6068 changed the runner's default from `claude-fable-5-2` to
`claude-opus-5-6`, with high effort still the runner default. These are configured
values, not evidence of the models that served the cohort. The current
`earlier_findings.ts` compares structured copies tolerantly, and
`pr_comments.ts` has a separate blocked dismissal message. The issue remains
actionable: those changes implement policy/settlement, not this measurement.
No reviewer deployment heartbeat or actual brief/model/effort pin was supplied
for any of the 112 PRs. **Rollout is unknown.** The transition window separates
code changes for description; it cannot establish exposure or isolate #6057
from #6068, #6137 or #6108.

## Observed results and denominators

| Period | PRs | PRs sent back / known histories | Change-request rounds | Review rounds | Merged / PRs | Median merge hours, merged only |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 15 | 2/15 | 2 | 20 | 14/15 | 11.367 |
| Transition | 69 | 0/64 | 0 | 54 | 69/69 | 0.801 |
| After | 28 | 2/28 | 8 | 17 | 28/28 | 0.439 |

The `periods` array in the JSON report carries these totals, with each
measure's known count and the median, minimum and maximum hours; `strata`
carries the same measures by size.

### Reviews made within the period only

This check was added on 29 December 2026, after the outcome analysis, so it is
not part of the fixed protocol. It counts only the reviews made before each PR's
own period ended:

| Period | PRs | PRs sent back / known histories | Change-request rounds | Review rounds |
| --- | ---: | ---: | ---: | ---: |
| Before | 15 | 1/15 | 1 | 4 |
| Transition | 69 | 0/64 | 0 | 50 |
| After | 28 | 2/28 | 2 | 10 |

For fleet-authored PRs only, the send-backs are 1/12 before and 2/14 after, with
the same review rounds (4, 50 and 10). The numbers are too small for any
conclusion. Merge times still span both regimes: of the 14 merged before-period
PRs, 10 merged at or after 22 December 00:00Z, nine of them after PR #6057
merged.

Five transition PRs have dismissed reviews with unknown original review states;
they are excluded from the send-back denominator. Dismissal is not a verified
rebuttal. No PR remained open at this cutoff; the before cohort includes one
closed, unmerged PR, excluded from the merge-time median. Open PRs are retained
and censored by the reporting code when present.

The small groups and confounding make an overall percentage comparison
unreliable. The JSON report includes 99% Wilson intervals for each stratum's and
each period's observed send-back proportion. Those intervals describe binomial
sampling uncertainty, not deployment uncertainty, missing history, selection
bias or causation. Task type and actual reviewer remain unknown for every PR. No
trusted fleet implementation attribution is claimed from GitHub authorship; see
[Fleet-authored PRs only](#fleet-authored-prs-only) for the author breakdown.
Within this one repository and unknown-task/reviewer stratum:

| Size | Before PRs sent back / PRs | After PRs sent back / PRs | Before median merge hours (denominator) | After median merge hours (denominator) |
| --- | ---: | ---: | ---: | ---: |
| Small | 0/1 | 0/1 | 0.709 (1) | 0.455 (1) |
| Medium | 0/3 | 1/9 | 2.827 (3) | 0.817 (9) |
| Large | 2/11 | 1/18 | 14.111 (10) | 0.411 (18) |

### Fleet-authored PRs only

The cohort includes PRs opened from the owner's account. On 29 December 2026,
after the outcome analysis, a read-only GitHub query recorded each PR's author
and the type labels on its closing issues in
[cohort-attribution.json](../evidence/review-study-6265/cohort-attribution.json).
The 42 PRs opened by the owner's account (3 before, 25 transition, 14 after)
have no recorded GitHub review, so they add to the denominator without any
chance of a send-back. This table is for the 70 PRs opened by the fleet accounts
(`VibeCoderST`, `stservice`). The report's `fleetPeriods` now gives this table,
from the author flags added to the snapshot on 29 December from
`cohort-attribution.json`:

| Period | Fleet PRs | PRs sent back / known histories | Change-request rounds | Review rounds | Median merge hours (denominator) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before | 12 | 2/12 | 2 | 20 | 11.657 (11) |
| Transition | 44 | 0/39 | 0 | 54 | 0.697 (44) |
| After | 14 | 2/14 | 8 | 17 | 0.383 (14) |

Counted to the cutoff, the send-back proportion is about the same in both
periods (2/12 and 2/14), with more change-request rounds after. Counting only
reviews made within each period it is 1/12 against 2/14. This gives no sign that
rework fell, and the groups are too small to show that it rose. An author
account does not prove which worker or build made a PR. Closing issues carry a
type label (`bug`, `security`, `documentation` or `enhancement`) for only 3/15
before PRs and 6/28 after PRs, and four of those six carry two. That is too few
to compare by task type, so the report keeps task type unknown.

### Unmeasured outcomes and CI, all 112 PRs

Distinct material defects, introduced versus exposed defects, unrelated debt,
invalid/duplicate/out-of-scope findings, independently verified rebuttals and
clean controls are **unmeasured**, because the local review log was absent and
no independently checked adjudications were supplied. A clean control needs
independent evidence, logs that cover the timeline and every logged finding
adjudicated as something other than an introduced or exposed defect, so a clean
PR that was wrongly sent back still counts as one; an introduced or exposed
finding, or a recorded escape, makes it false. Empty finding arrays in the JSON
carry `findingCoverage: unknown`; they are not zero-defect claims. The sidecar
accepts per-finding settlement as fixed, disproved, blocked or unresolved, tied
to stable shadow observation ids. Unsupported judgements stay unresolved. Source
evidence and independent adjudication are required; merge and dismissal alone
are insufficient.

There are 15 observed workflow attempts on three after-period PRs. The explicit
100-call CI budget left 109/112 PRs with incomplete CI history, which give no
run or failure count, so CI activity cannot be compared across periods. Failure
signals count failed, timed-out and action-required conclusions. These CI
signals and recorded infrastructure blockers are separate from confirmed
regressions; missing infrastructure classification remains unknown. Green times,
invocation cost and agent hours are unknown where no linked event records them.
Follow-up fix counts are unknown because the worker does not yet record
follow-up repair PRs. Time to green is read from the lifecycle writer's passing
`quality` gates, and is unknown for all 112 PRs because the retained events hold
no `quality` gate. A check on 29 December 2026 on host `vibe-coder-68615` read
the seven lifecycle ledger files in its work directory, and none held a
`quality` gate for a cohort PR. No avoidable commit, review or CI saving is
asserted: no independently supported actual-waste records were supplied.
Invocation hours are not total fleet-hours, and API-equivalent estimates are not
subscription bills.

Workflow activity counts attempts started by the cutoff. Failure signals count
only attempts whose completion and outcome were recorded by the cutoff; an
eventual failure after it is censored. No completed outcome leaves that metric
unknown. The JSON report was regenerated on 29 December 2026, adding only the
in-period counts, one limitation and the fleet-author fields. Offline replay
reproduces the committed JSON exactly, including its 112 PRs, 15 workflow attempts and 109 incomplete CI
histories; the totals in the "Observed results" period table are unchanged.

The existing regression-learning command read the current summary archive and
found **zero escaped-regression records**, with incomplete host history. This is
missing ascertainment, not evidence of zero escapes, so the report gives an
unknown escape count for every PR while the command's record count stays zero.
`recordedReverts` is likewise unknown for every PR because the snapshot recorded
none, which is not proof that there were none. No revert or failed post-merge
check is promoted to a confirmed attributed defect. Merged PRs have post-merge
observation horizons of 115.061–191.361 hours before, versus 18.433–71.348 hours
after. These unequal, short horizons cannot support a non-inferiority or
no-missed-defect conclusion.

## Sources, coverage and public evidence

No fleet archive was supplied. This is **single-host**, collected on
`vibe-coder-43422`. Its local lifecycle ledger covers 28 October through
28 December; 51 public VibeCoder events at/before the cutoff were retained,
48 of them inside the collection window. The other local ledger filename was
not treated as an independent fleet archive. Other hosts' review logs,
review-run attempts, subscription credit logs and deployment histories are
not covered. The resolved local review-log path had no `log.jsonl`.

GitHub supplied 112 public repository PRs created in the seven-day collection
window, with no PR-cap truncation. Collection used GETs through the existing
snapshot collector. The committed [snapshot](../evidence/review-study-6265/snapshot.json)
is a minimised replay input: it retains PR observations, review/commit
identities, sizes, a fleet-author flag for each PR (added on 29 December from
the cohort attribution), workflow attempts and the public lifecycle rows; omits
unverified general-completion actions, check/job duplicates and workflow
names; and withholds branch names. The
[report](../evidence/review-study-6265/report.json) is the public projection,
with one row per PR and grouped denominators. Raw quotes, private-repository
identities and local source paths do not enter that projection. The
[cohort attribution](../evidence/review-study-6265/cohort-attribution.json) file
records each PR's author and closing-issue type labels.

```mermaid
flowchart LR
  G[GitHub GETs] --> S[Completion snapshot]
  L[Local logs and lifecycle] --> S
  S --> R[Study public projection]
  P[Fixed protocol and adjudications] --> R
  A[Existing regression-learning report] --> R
  H[Held-out paired brief replay] --> E[Separate controlled result]
  W[Existing shadow records] --> E
```

## Implementation safety review

`worker/deno/lib/scoped_review_measurement.ts` calculates a read-only projection:
public repository rows are explicitly allowlisted, finding text is withheld,
and missing provenance remains unknown. `worker/deno/lib/reviewer_brief_pair.ts`
delegates corpus validation, scoring and subscription access to the existing
evaluator, applying identical request/time caps to each arm. Neither module
posts reviews or changes merge policy. The shared guidance event type and
hit/track/retirement lookups live in `fleet_review_log.ts` and the reviewer
script imports them from there, so the reporting import graph stays inside the
staged worker. The coverage top-up claims
these two new modules; it is not a claim of deployment or an independent audit.

## Separate paired brief comparison

The [paired artefact](../evidence/review-study-6265/paired.json) attempted the
same 12 held-out cases with old and new brief files pinned to the parent of
PR #6057 (`0338d461691db480875d4b6caae3e716570ba3cb`) and #6057's merge revision.
Corpus hash: `e335793ae188e548167eff2a7da2fcec17afeefa3d403cc6f4032ad949aac1e6`.
The artefact records both brief hashes. Both arms requested
`claude-opus-5-6`, high effort, one sample, a cap of 16 calls per arm,
120 seconds per arm and 30 seconds per request. The cap now counts model
attempts, retries included. The outer command was bounded at 300 seconds.

Both arms stopped after two consecutive failures: **“Claude subscription proof
unavailable in the isolated invocation environment”**. No response was scored:
0/12 known per arm, 0/12 comparable pairs. Actual served reviewer is unknown;
there is no controlled precision, recall or savings result. No metered fallback
was attempted. No local shadow records were supplied; that separate filter
comparison is unknown. Scripted unit-test results are not reviewer performance.
On 29 December 2026 `claude auth status` on `vibe-coder-68615` reported no
signed-in account, so the paired run was not repeated.

## Reproduction commands

From `worker/deno`, replay the committed evidence without network access:

```bash
timeout 60 deno task pr-completion-report \
  --input ../../docs/evidence/review-study-6265/snapshot.json \
  --study ../../docs/evidence/review-study-6265/protocol.json < /dev/null
```

Collect a fresh snapshot with the same creation windows and bounded CI reads
(the GitHub observation instant and later history will differ):

```bash
timeout 900 deno task pr-completion-report --collect \
  --repos stSoftwareAU/VibeCoder \
  --start 2026-12-20T00:00:00Z --end 2026-12-27T00:00:00Z \
  --expected-revision 9ebaebaedb9e3f4ac833b905214e96958fd54b1d \
  --audit-dir /tmp/review-study-no-archive \
  --lifecycle-ledger /home/vibe/auto-issue-work/lifecycle_ledger_vibe-coder-43422.jsonl \
  --max-prs-per-repo 200 --ci-call-budget 100 \
  --study ../../docs/evidence/review-study-6265/protocol.json \
  --write-snapshot /tmp/review-study-snapshot.json < /dev/null
```

The attribution was gathered with the author and label query below, one PR at a
time; substitute each PR number. The report's `fleetPeriods` gives the
fleet-only table.

```bash
gh api graphql -f query='query { repository(owner: "stSoftwareAU", name: "VibeCoder") { pullRequest(number: 6228) { author { login } closingIssuesReferences(first: 5) { nodes { labels(first: 20) { nodes { name } } } } } } }'
```

`--expected-revision` is a collection expectation, not proof of deployment.
Supply exported `--review-log`, `--review-run-dir`, `--lifecycle-ledger` and
`--audit-dir` sources to extend coverage. Keep raw snapshots outside public
repositories. The study type in `worker/deno/lib/scoped_review_measurement.ts`
defines adjudication and provenance inputs. Re-run the pinned historical brief
command in [the evaluation manual](../../evals/reviewer_accuracy/README.md#paired-historical-briefs)
with those immutable brief files and the same caps. Code acceptance is covered
by deterministic tests; actual rollout, fleet-wide coverage and longer
post-merge evidence remain separate operational unknowns.

Not performed: fleet archive analysis or a successful live reviewer comparison.
Remaining risk: missing findings and unequal regression observation horizons
prevent a safety or rework-effect conclusion.
