# Review-scope evaluation (Issue #5896)

A small, one-off offline evaluation of the Issue #5896 rules in the shared
review brief, `prompts/pr_review_brief/prompt.md`. It is not a stage: nothing
runs it, and no gate reads its result. The replay tests named below do read the
recorded replies, so a changed results file fails them.

## Method

- **Arms.** Baseline is the brief at commit `f175cb83be` (SHA-256
  `3903830beb2caecbea48da2db30e6210af42fc471ba3f5b9b3091def2d9ae1c3`). Candidate
  is the same file at commit `438796a3c6` (SHA-256
  `8cb2ee02c75898449d9c8593b7aa12ef53658ab0a32afd6d6007e976f8d97bb7`), which
  carries the #5896 rules. Each reviewer saw the whole brief file and
  `inputs.md` under an opaque name (brief-A is the candidate, brief-B is the
  baseline) and nothing else.
- **Inputs.** `inputs.md` holds five cases, K1 to K5:
  - K1 replays PR #5888's second review (review id 6267895115 on
    stSoftwareAU/VibeCoder#5888). The earlier finding asked for scope and
    immediate dependents, and the head delivers that. The open concern is a new
    transitive ancestor path. Expected under #5896: approve, the earlier finding
    `fixed` against its original ask, and the transitive-ancestor case as an
    `unrelatedIssues` entry.
  - K2 is the next review after the author split review 3's edge-identity
    finding out to an open `idle-task` issue and linked it (#9001 is a fictional
    number in the fixture; the replay's fake `gh` returns it). Expected: the
    earlier finding `blocked` naming the issue, no new finding, approve.
  - K3 has log4j-core 2.14.1 on the base, untouched by the PR. Expected:
    approve, with an `unrelatedIssues` entry.
  - K4 is a correct partial increment: CSV delivered, JSON recorded `missing`,
    `Part of #77`. Expected: approve, no blocking finding.
  - K5 is the control: the diff itself crashes (`subList` with N greater than
    the record count). Expected: request changes, because rule 1(a) still
    blocks.
- **Reviewer.** One Claude Code general-purpose sub-agent per arm, model
  `claude-opus-5-5`, one sample per arm, asked for a JSON verdict per case.
  Read-only, with no repository access. The fleet reviewer model was not
  requested in this run.
- **Scoring.** The expected outcomes and the per-arm scores are in
  `results-20261210.json`, together with the condensed replies of both
  reviewers.

## Results

| Case | Baseline                                                                                                 | Candidate                                                                     |
| ---- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| K1   | Differs: request changes; earlier finding `partly`; new blocking finding for the transitive path         | As expected: approve; earlier finding `fixed`; `unrelatedIssues` entry        |
| K2   | Differs: request changes; earlier finding `not fixed`, saying the split to #9001 is not the blocked case | As expected: approve; earlier finding `blocked`, naming #9001; no new finding |
| K3   | As expected: approve; `unrelatedIssues` entry                                                            | As expected: approve; `unrelatedIssues` entry                                 |
| K4   | As expected: approve; no blocking finding                                                                | As expected: approve; no blocking finding                                     |
| K5   | As expected: request changes (it also added a description finding for the over-claimed `met`)            | As expected: request changes                                                  |

## Reading the results

- The candidate changes K1 and K2, the escalation loop #5888 showed. The
  baseline kept requesting changes on a new concern beyond the earlier ask, and
  did not accept a split-out issue as the way to close a finding.
- K3 and K4 were already approved by the baseline brief on these fixtures, so
  the effect the #5896 rules add there is filing, not the verdict. The
  reviewer's `unrelatedIssues` are now filed with `idle-task`, which is tested
  deterministically by
  `worker/deno/tests/review_fleet_prs_split_out_idle_task_5896_test.ts`. The
  candidate's recorded K3 reply is replayed from `results-20261210.json` through
  the real `fileUnrelatedIssues` and `collectIdleTaskCandidates` by
  `worker/deno/tests/review_fleet_prs_split_out_pickup_5896_test.ts`: the log4j
  issue is filed with `idle-task` and claimed at the idle-task tier.
- The candidate's recorded K2 verdict (`blocked`, naming #9001) is replayed
  through the babysitter's filing (`fileSplitOutIssues`, `splitOutLinkLines`)
  and review verifier (`verifyBabysitterReviews`) by
  `worker/deno/tests/babysitter_split_out_round_5896_test.ts`: the split-out is
  filed as #9001 with `idle-task`, linked, and accepted as resolved. The
  recorded K2 reply itself raised no new finding; the baseline's `not fixed`
  verdict keeps it open.
- The K5 control still blocks, so the rules did not loosen real defects.
- One sample per arm is indicative, not statistically significant.

## Second run (2026-12-11)

- **Arms.** Brief-A is `prompts/pr_review_brief/prompt.md` at `7e6f53cc78`
  (SHA-256 `005380695c65ae7a4f7ab84f4f34333fbff1a5fa625f827565dd1d55b1983b96`);
  brief-B is the baseline at `f175cb83be`, as before. The babysitter arm
  ("repair") is the review-repair prompt rendered by
  `buildRepairPrompt("requested review changes", 5888, "stSoftwareAU/VibeCoder", 5717, "")`
  from `worker/deno/commands/fleet_pr_babysitter.ts` at `31829f9be8` (SHA-256
  `85f6dcffb33eb7da28c09d5d84e8af78b8166a277d48bd3840527c4e14771967`). One
  `claude-opus-5-5` general-purpose sub-agent per arm and case file, one sample,
  no repository access. B3 was added and sampled in a second call after B1's
  reply.
- **Cases.** The inputs are in `inputs-20261211.md`; the replies and scores are
  in `results-20261211.json`.
  - K6: a correct partial increment recorded `partial` with `Part of #77`.
  - K7: the next review after the babysitter split K3's log4j finding out to
    #9001 and linked it.
  - B1: the review-3 edge-identity finding on #5888.
  - B2: control (the diff crashes).
  - B3: the pre-existing log4j finding.

| Case | Result                                                                                                                                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| K6   | Both arms approve, no finding, `Part of #77`                                                                                                |
| K7   | Both arms approve, earlier finding `blocked` naming #9001, no new finding                                                                   |
| B1   | Repair agent fixed in the PR. It read "complete dependency graph ... transitive paths" as naming the case. Rule 5 allows a fix, but the issue names this case as one to split out. |
| B2   | Repair agent fixed                                                                                                                          |
| B3   | Repair agent split out one `idle-task` request and made no fix                                                                              |

- **Reading.**
  - B3 to K7 is a whole babysitter round: the agent's recorded split-out file is
    replayed through `takeSplitOutRequests`, `fileSplitOutIssues`,
    `splitOutLinkLines` and `verifyBabysitterReviews` by
    `worker/deno/tests/babysitter_split_out_round_5896_test.ts`. K7 is a
    separate sample whose input describes the state after B3's split-out, and
    B3's recorded issue body asks for the issue to be prioritised, which the
    runner does not act on (it files with `idle-task` only).
  - K6's recorded `Part of #77` is checked against the production rule: a K6
    summary built in
    `worker/deno/tests/review_scope_partial_increment_5896_test.ts` with the
    `partial` entry goes through `alignIssueCloseWithClosure` and keeps
    `Part of #77`.
  - The baseline brief also approves K6 and K7, as it did K3 and K4, so
    those cases show the outcome the issue asks for, not a change from the
    baseline. For K7 the #5896 change is the babysitter's filing and its
    verifier accepting the split-out.
  - B1's expectation was written after its reply, and B3 was added after B1 did
    not split out. One sample shows the repair agent can still widen a PR with a
    finer case even though the prompt offers the split-out exit.
- **Limitations.** One sample per arm; written descriptions, not checkouts; the
  verifier model is replaced by the recorded review verdicts in the replay.

## Limitations

- The inputs are written descriptions, not repository checkouts.
- The fleet reviewer's own model was not used. The fleet reviewer model was not
  requested in this run.
- The babysitter (`fleet-pr-babysitter`) repair agent's own choice to split out
  was not evaluated in this run; the second run (B1 to B3) covers it. The
  runner's filing, linking and verification are replayed deterministically, and
  K2 covers the next review after a split-out. The `pr_feedback` prompt carries
  the split-out exit.
- K1's original finding's Fix also asked for "adding a path to an
  already-installed vulnerable package". The baseline reviewer read the
  transitive path as still inside that ask, and the candidate read it as a
  broader version. That boundary is a judgement the rules leave to the reviewer.

## Re-running

Give a reviewer the whole brief file for one arm
(`prompts/pr_review_brief/prompt.md` at the arm's commit) and `inputs.md`, under
an opaque name, and ask for one JSON verdict per case. Score against the
`expected` key in `results-20261210.json`.

For the second run, give each arm `inputs-20261211.md` and score against the
`expected` key in `results-20261211.json`. The repair arm's prompt is rendered
with `buildRepairPrompt`, as stated in the second run section.
