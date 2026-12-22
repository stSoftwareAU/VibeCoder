# PR Summary — Issue #5957

## Summary

The milestone resolution gate refused, every cycle, a resolution of a private
Node repository whose `quality.sh` fails at its Cypress step on the fleet host.
npm 12 blocks Cypress's install script ("not covered by allowScripts") and the
fallback download fails, so the default branch tip fails the same way. A
`quality.sh` failure that is not a timeout is now compared with a run of the
same script on the default branch tip (`HEAD^2` of the resolution merge), in a
temporary detached worktree the gate creates and removes. The resolution is
accepted only when the merged tree's failure is the tip's own failure, compared
exactly. The `✅` steps the merged tree passed are the verification. The failing
step and every step after it are left to the milestone PR's CI and named as
such.

This run resumes the abandoned branch of PR #6040, as the 19 December triage
comment asked, and fixes its outstanding review findings. Comparison keys are no
longer duration-masked or secret-redacted, so `Received: "3s"` is not matched
against the tip's `Received: "2s"`. Output after a `❌` marker is compared up to
the next step mark. Step marks count only at the start of a line. The tests
answer by command and checked-out content and do not count mock calls.

The pre-PR verifier then ran the gate end to end as the `agent` account. Two
problems showed up. The worktree was left behind once `quality.sh` wrote a
directory there (a Node install's `node_modules`). The refusal detail also named
the worktree's random directory, so the repeated-refusal record (Issue #2388)
never latched. The worker now removes what `agent` wrote as `agent`, using the
Issue #5105 remover, and then removes the rest itself. The directory name is
shown as `.vibe-default-tip-*` in every reason and cleanup failure. Closes
#5957.

## Spec

### Intent and Rationale

- `quality.sh` is the whole verification of a tree with no Deno or Cargo project
  (Issue #5731), so a host-only failure in it refused every resolution,
  uncharged, forever. The default tip is the only reference that separates "the
  host cannot run this step" from "the resolution broke this step".
- The issue says to fix the gate, not the conflict. Running the script on the
  tip in a worktree reuses the repository's own check unchanged. It does not
  need a Cypress-specific pattern that would break on the next host gap.

### Essential Design Decisions

- Fail closed. The gate refuses when the tip passes, the exit codes differ, the
  merged run has no `❌` line or no failure diagnostic, the merged run has a
  `❌` line, diagnostic or failing-step output line the tip lacks, the merged
  run has no `✅` step, the tip passes a `✅` step the tree did not, the merge
  has no second parent, the worktree cannot be made, no budget is left, or the
  tip's run times out, cannot run or is left to CI. A timed-out merged run keeps
  its `check-timed-out` cause and gets no tip run.
- Matching step labels are not proof (the owner's 19 December comment). The `❌`
  lines, the failure diagnostics and every line of the failing step's output are
  compared exactly. Only tree paths are masked, ANSI is stripped, whitespace is
  collapsed and `⏱` timing lines are dropped. No duration is masked and no
  secret is redacted in a comparison key. Secrets are redacted only in printed
  reasons. The `✅` step identity masks durations and test counts, because it
  decides "same step", not "same failure".
- An unexecuted later check is not counted as verified. The passed detail says
  quality.sh failed at the shared step and that "that step and every step after
  it did not complete here". The note travels in `suiteLeftToCi`, and the commit
  message, the conflict comment and the sync note say a check did not run _or
  did not complete_. The detail never says quality.sh passed.
- The tip worktree is removed whoever wrote into it. When the worker is refused,
  `removeTipWorktree` hands the directory to the Issue #5105
  `targetDirRemovalAsAccount`, rooted at the clone's parent. That remover
  refuses anything but the `agent` account and a plain entry directly in that
  parent. The worker then removes what is left and prunes. A
  `git worktree
  remove` failure is reported only when the directory is still
  there.
- A refusal's detail is the identity the repeated-refusal record compares
  exactly, so nothing run-specific reaches it. The worktree's random name is
  replaced by `.vibe-default-tip-*` in git's stderr, in the reason and in
  cleanup failures. This covers both callers of `verifyResolvedTree`:
  `git_pull.ts`'s default resolution gate and `milestone_merge_only.ts`'s.
- The tip worktree sits beside the clone, so the gate credential source cannot
  find its repository. The tip run is therefore handed the clone as
  `credentialDir` and gets the same declared `quality_credentials` as the merged
  run.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@c0c8f03e4aaa — since
  2026-12-15T02:00:01Z (issue opened) — NOT verified:
  `milestone_resolution_gate.ts` is named without a directory and is not a file
  at the root of main, so it was not checked. Classification: **actionable**. I
  checked it myself:
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-15T02:00:01Z&path=worker/deno/lib/milestone_resolution_gate.ts"`
  returns no commits, and the repository has no `INTENT.md`.
- The cause was diagnosed in the issue comment of 17 December by reproducing the
  merge of `7edb5780a75d` into `1703a6ff53e7`. Every stage before Cypress passed
  on the merged tree, and the default tip failed at Cypress with exit 1. The
  private repository's name is withheld, and the 15 and 20 December host logs
  were not available to this run.
- The fleet host runs npm 12.2.3, whose default `allowScripts` policy blocks
  install scripts. That is why Cypress has no binary here, while CI does.

## Evidence

Backend/CLI change; no UI file is touched. The tests below cover it.

```mermaid
flowchart TD
    Q[quality.sh on resolved tree] -->|exit 0| P[passed]
    Q -->|timed out| R1[refused: check-timed-out]
    Q -->|failed| W[run quality.sh on HEAD^2 in a temp worktree]
    W -->|worktree / budget / tip run problem| R2[refused]
    W --> C{tip fails with same exit code,<br/>every ❌ line, diagnostic and failing-step<br/>output line matched exactly,<br/>and every tip ✅ step passed on the tree?}
    C -->|no| R3[refused, reason names the line]
    C -->|yes| A[passed: ✅ steps verified;<br/>failing step and later steps left to CI]
    W -.->|always| X[worktree removed and pruned;<br/>what agent wrote removed as agent]
```

Issue numbers cited as provenance:

- #5957: Milestone sync gate cannot verify a resolution it keeps refusing: a
  private fleet repo (85a19344a2d1)
- #5731, #4422, #4441, #4326 and #974 are existing gate-history citations next
  to the lines they already annotate.
- #2388 is the repeated-refusal record the stable refusal detail lets latch, and
  #5105 is the as-account remover the tip worktree's cleanup reuses.

## Reproduction

- **symptom** — the resolution gate refused every resolution of a Node
  repository whose `quality.sh` fails at its Cypress step on the host, the
  default tip included, so the milestone was held back every cycle
- **status** — `verified` — with `origin/main`'s
  `worker/deno/lib/milestone_resolution_gate.ts` restored, the regression test
  failed (`AssertionError: Values are not equal. - failed + passed`); it passes
  on the head. The three new review-finding tests (changed quoted duration,
  non-`⏱` duration control, differing secret) and the two classification tests
  (output after `❌`, mid-line `✅`) each failed against the previous branch
  head's helper and pass now. The two verifier-finding tests (the real `agent`
  run whose `quality.sh` writes `node_modules`, and the twice-refused detail)
  failed at commit `50441697d`: the first because the detail said "could not
  remove" and the worktree was left, the second because the detail named
  `/tmp/.vibe-default-tip-<hex>`. Both pass now.
- **regression test** —
  `worker/deno/tests/milestone_resolution_gate_default_tip_5957_test.ts::verifyResolvedTree - a quality.sh failure the default branch tip also has is accepted and left to CI (Issue #5957)`

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Prose about the PR's own change / no silent pass: output after
  a `❌` marker was dropped when a `✅` step followed — evidence:
  `worker/deno/lib/resolution_gate_default_tip.ts:305` — reason: fixed in this
  diff (pending lines are flushed into the failing-step output on the next `✅`
  when the last step failed; test "output after a failing step is compared up to
  the next step mark")
- **violation** — Writing a gate over text (look-alikes): step marks matched
  anywhere in a line — evidence:
  `worker/deno/lib/resolution_gate_default_tip.ts:301` — reason: fixed in this
  diff (`startsWith`; test "a step mark inside a failing step's output is not a
  passed step")
- **violation** — A refusal test must be refused by the rule it names —
  evidence:
  `worker/deno/tests/milestone_resolution_gate_default_tip_5957_test.ts:763` —
  reason: fixed in this diff (both tests assert their reason and carry an
  accepted control)
- **violation** — One hostile case per regex on untrusted text (`stepIdentity`,
  `/\s+/g`) — evidence: `worker/deno/lib/resolution_gate_default_tip.ts:335` —
  reason: fixed in this diff (50,000-digit step line and 100,000-space line
  cases)
- **violation** — Never let a unit test inherit the host's state (fixed
  `/tmp/m`, `/tmp/t`) — evidence:
  `worker/deno/tests/milestone_resolution_gate_default_tip_5957_test.ts:505` —
  reason: fixed in this diff (private `Deno.makeTempDir` trees per test)
- **violation** — A new case re-reads the text it now reaches (comment, commit
  message, passed detail) — evidence:
  `worker/deno/lib/milestone_sync_conflict.ts:374` — reason: fixed in this diff
  (wording changed, with new tests for the comment and the commit message)
- **clean** — no call-count, call-order or captured-argument assertions;
  fail-closed branches; no lossy normalisation in comparison keys; edited 4326
  expectations keep their fixtures; existing failing-`quality.sh` tests still
  reach their refusal; shallow-checkout safety (`HEAD^2` of a locally made
  merge); test-only members; Australian English; check-where-you-insert

## Test Plan

- `worker/deno/tests/milestone_resolution_gate_default_tip_5957_test.ts` (new,
  37 tests). The `verifyResolvedTree` cases build a real merge commit and a real
  worktree. The fake `quality.sh` answers only to `quality.sh` run as a script.
  It gives the tip result only in a checkout whose `side.txt` reads `default`
  and which has no `mine.txt` (the `HEAD^2` side). Any other command or commit
  gets an answer that makes the gate refuse. Cases:
  - accepted and left to CI, with the passed detail naming the `✅` steps as the
    whole verification;
  - an extra `FAIL` line behind the same `❌` label is refused, and accepted
    without it;
  - a changed quoted duration (`Received: "3s"` against `"2s"`) is refused, and
    the same value is accepted;
  - a differing `⏱` timing line is accepted, while a differing non-`⏱` duration
    line is refused;
  - changed `Received:` detail is refused;
  - a `✅` step the tip passes but the tree did not reach is refused;
  - each of these is refused: no `✅` step, the tip passing, differing exit
    codes, a missing `❌` line, a non-merge HEAD, a timeout on either side, and
    a spent budget.
  - Pure `decideSharedQualityFailure` cases with literal reasons and accepted
    controls: output after a `❌` marker, a mid-line `✅`, a differing secret
    (refused, with the placeholder printed and the token not), numeric step
    identities, symlinked tree paths, and hostile inputs for each regex. Two
    credential cases use a spawn fake that answers by the token it receives.
  - A real run through the production `spawnTask` as the `agent` account, where
    the host has one (skipped otherwise, like the real-agent tests in
    `untrusted_gate_spawn_test.ts`). The clone is in a setgid, sticky work root,
    and its `quality.sh` writes `node_modules/pkg/lib` and then fails at a
    shared step. The test asserts that the run passes, that `node_modules` is
    owned by `agent`, that the detail has no cleanup failure, that only the
    clone is left in the work root, and that git lists one worktree.
  - Refusing the same resolution twice with a tip cleanup failure gives equal
    `detail`s. The detail names `.vibe-default-tip-*` and never the real
    directory.
  - `removeTipWorktree` with a removal fake. A worker refusal followed by a
    failing as-account removal reports both and leaves the directory. When the
    account removal works, the directory is gone and nothing is reported.
- `worker/deno/tests/milestone_gate_repair_land_unverified_4326_test.ts`
  (edited). The escalation text for `suiteLeftToCi` went from "The repository's
  type check passed, but … did NOT run … (Issue #4422)" to "The checks that ran
  passed, but … did NOT complete … (Issues #4422, #5957)". The old text is false
  for a Node tree whose quality.sh failed at a shared step. With `checkLeftToCi`
  also set, "The same applies to" is replaced by "…: that check did NOT complete
  on this host either". That assertion is inverted to absent, and the new text
  is asserted. The same Issue #4422 fixtures and the passed-case negative
  assertion are kept, and new cases cover the Issue #5957 note alone and
  combined with `checkLeftToCi`.
- `worker/deno/tests/milestone_conflict_triage_test.ts`: new test that the
  resolution commit message says "did not run or did not complete" and names the
  shared quality.sh failure.
- `worker/deno/tests/untrusted_gate_spawn_test.ts`: new test "a command run
  outside its clone takes the credentials of the checkout it names (Issue
  #5957)". It asserts the command's stdout, which depends on the token given,
  with `credentialDir` set and omitted.
- Ran `deno test -A` on every `milestone_resolution_gate*`,
  `milestone_merge_only*`, `milestone_sync_conflict*`,
  `milestone_conflict_triage`, `*4326*`, `milestone_sync_streak` and
  `untrusted_gate_spawn` test file: 300 passed. `git_pull_*` and
  `heavy_build_gate*`: 120 passed. On this host the real `agent` test ran
  (worker uid 1000, `agent` uid 1001 via `sudo -n`), and no
  `.vibe-default-tip-*` directory was left in `/tmp`.
- Ran `./quality.sh < /dev/null` on the previous head (`50441697d`), before the
  verifier fixes. It was not re-run here; the worker re-runs the quality gate on
  this head. That run gave `Result: PASSED (with skipped checks)`. The deno unit
  suite passed. `config integration` was skipped (no `.config.json`) and
  `checkov` was skipped (no checkov binary on the host).

## Not done or not checked

- The fix was not run against the private repository's real `quality.sh`. The
  fixtures follow its `✅`/`❌` line convention as described in the 17 December
  diagnosis. A script that prints its step marks other than at line start is
  refused (fail closed).
- `git_pull.ts`'s sync-note wording for `suiteLeftToCi` (Issues #4422, #5957)
  has no test of its own.
- Refusal reasons quote lines redacted one line at a time, so a PEM body line
  inside failing-step output could be printed in a reason. The refused outcome's
  `output` tail was already carried unredacted before this change.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
