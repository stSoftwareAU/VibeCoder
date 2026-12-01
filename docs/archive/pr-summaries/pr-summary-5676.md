## Summary

VibeCoder's default branch now requires code-owner review.
`infra/rulesets/main.json` sets `require_code_owner_review: true`, so a PR that
touches `/.github/` or `/infra/rulesets/` waits for an approval from @nleck or
@Green-Beret. `repo-settings-harden` no longer plans "Stop requiring code-owner
review" for `stSoftwareAU/VibeCoder`, and still turns it off on every other
fleet repository. The CODEOWNERS header, THREAT-MODEL R14, the best-practice
prompt, CONTRIBUTING and the setup and audit docs now describe that split.

The committed ruleset reaches GitHub only when an admin applies it. Until that
is done and `check-main-ruleset` shows no drift, the live branch still has
code-owner review off. Part of #5676.

## Spec

### Intent and Rationale

- A stolen collaborator credential could merge a workflow edit on the fleet
  reviewer App's approval alone. An App can never be a code owner, so requiring
  code-owner review puts a human in front of every `/.github/` change.
- The issue offered two ways to stop `repo-settings-harden` reverting the
  setting: exempt VibeCoder, or make it honour `main.json`. Exempting it is the
  smaller change. The planner already has the repository slug, and it never
  needs to read the committed ruleset file.

### Essential Design Decisions

- One owner for the exemption: `CODE_OWNER_REVIEW_REPOS` and
  `keepsCodeOwnerReview(repo)` in `worker/deno/lib/repo_settings_harden.ts`. The
  match ignores case, because GitHub slugs do. `hardenRepoInto` passes the
  result as `PlanOptions.keepCodeOwnerReview`. The setup sync
  (`repo_settings_harden_sync.ts`) and the `repo-settings-harden` command both
  plan through `hardenRepo`, so both get the exemption.
- When the option is absent the step plans as before, so every other repository
  and every existing caller still has code-owner review turned off. Harden never
  turns code-owner review on anywhere.
- `required_approving_review_count` stays `0` in `main.json`. The issue asked
  for this to be checked on a test PR, and that was not done (see Undiscoverable
  Facts). Assumption: VibeCoder's live `main` also carries the `Review Needed`
  ruleset, which requires 1 approval, and GitHub applies every rule on the
  branch. So the branch keeps a one-approval floor, and code-owner review adds
  its own requirement on top.
- The best-practice prompt is inlined into issue bodies in other repositories,
  so it cites `stSoftwareAU/VibeCoder#5676` in full rather than a bare `#5676`
  (`idle_task_cross_repo_body_refs_test.ts`).

### Undiscoverable Facts

- Read on 2026-11-30 with
  `gh api repos/stSoftwareAU/VibeCoder/rules/branches/main`, VibeCoder's live
  `main` has two `pull_request` rules: `Review Needed` (ruleset 21066714, 1
  approval) and `main` (ruleset 21019403, 0 approvals). Both have
  `require_code_owner_review: false`.
- No test PR was opened to confirm that GitHub enforces code-owner approval with
  a count of `0`. Changing the live ruleset needs an admin token, and
  `check-main-ruleset` only reads.
- Owner step: after merge, apply `infra/rulesets/main.json` to ruleset 21019403
  (the `gh api` PUT that `check-main-ruleset` suggests). Then run
  `deno run --allow-all mod.ts check-main-ruleset` and confirm it reports no
  drift.

## Evidence

Backend, configuration and docs only; no UI file is touched.

```mermaid
flowchart TD
    H[hardenRepo repo] --> K{keepsCodeOwnerReview repo?}
    K -->|stSoftwareAU/VibeCoder, any case| N[no code-owner step planned:<br/>main.json's true stays]
    K -->|any other repo| R{a pull_request rule requires<br/>code-owner review?}
    R -->|yes| O[Stop requiring code-owner review]
    R -->|no| X[nothing planned]
```

Issue numbers this diff cites:

- #5676: Require code-owner review for /.github/ on VibeCoder's main
  (insider-threat chapter 12)

Related existing rules checked for the prompt and policy change:

- The "off is never a finding" rule in `repo_settings_scanner.ts`: off stays a
  non-finding.
- The `code_owner_review_off_policy_test.ts` pins and THREAT-MODEL R14: both now
  give the same split as the prompt.
- The cross-repo bare-reference rule in
  `idle_task_cross_repo_body_refs_test.ts`.

I applied the new rule to this PR's own diff. Every place that states it (the
prompt, R14, CODEOWNERS, CONTRIBUTING, SETUP, GITHUB-ACTIONS-AUDIT-SCAN,
`setup.sh`, the command help and the module headers) names VibeCoder as the one
exception.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — `infra/rulesets/main.json` requires code-owner review on the
  default branch, and the live ruleset matches after `check-main-ruleset` —
  evidence: `infra/rulesets/main.json`,
  `worker/deno/tests/main_branch_ruleset_test.ts::diffLiveRuleset - the committed main.json requires code-owner review (Issue #5676) and secret-scanning alert resolution (Issue #2169)`
  — reviewer: partial — reason: the committed file is done. Run on 2026-11-30,
  `check-main-ruleset` still reports
  `rules.pull_request.require_code_owner_review: applied false, committed true`
  for ruleset 21019403. Applying it needs an admin PUT to production branch
  protection, which is the owner step after merge. The test PR for an approval
  count of `0` was not run either.
- **met** — `repo-settings-harden` no longer plans "Stop requiring code-owner
  review" for VibeCoder, with a test that shows it — evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - code-owner review is left on for VibeCoder, whatever the case, and still turned off elsewhere (Issue #5676)`
  — reviewer: met
- **met** — The CODEOWNERS header, `codeowners_test.ts`, THREAT-MODEL R14 and
  the best-practice prompt agree with the new policy — evidence:
  `.github/CODEOWNERS`, `docs/THREAT-MODEL.md`,
  `prompts/best_practices/buckets/general.md`,
  `worker/deno/tests/code_owner_review_off_policy_test.ts::code-owner policy - the best-practice prompt forbids recommending code-owner review`
  — reviewer: met — reason: the reviewer also flagged `CONTRIBUTING.md` still
  saying "not required"; that was fixed in this diff.
- **partial** — `gate` is green on the PR — evidence: local `./quality.sh` on
  ea5e596bb, "Result: PASSED (with skipped checks)" — reviewer: missing —
  reason: no PR is raised yet, so CI has not run; the worker re-runs the gate on
  this head — remaining: merge-verification-only
- **unrequested** — the chapter 12 "Status" line and the past-tense Gap bullet
  in `docs/security/github-actions-insider-threat-gap-analysis.md` — reviewer:
  unrequested — reason: the analysis described the pre-#5676 state in the
  present tense, which this change makes false; the Status line says the live
  ruleset follows once an admin applies it
- **unrequested** — the `repo-settings-harden` row in the `docs/SETUP.md`
  command table — reviewer: unrequested — reason: it claimed harden requires
  code-owner review once CODEOWNERS exists; the row now says off, with VibeCoder
  excepted, which is the behaviour this change sets
- **unrequested** — `tests/git_operations_subprocess_test.ts` added to
  `SUBPROCESS_TIMING_TEST_FILES` in
  `worker/deno/lib/parallel_unsafe_test_manifest.ts` — reviewer: unrequested —
  reason: the pre-push gate failed this PR on that file's time budget (both
  tests over 1s, each spawning a child `deno test`); the entry moves the file
  to the serial pass and exempts it from the unit-test time budget, as for the
  other subprocess-timing files
- **unrequested** — the memoised mutator scan in
  `worker/deno/tests/parallel_safety_cap_test.ts` — reviewer: unrequested —
  reason: the same gate run put both tests over the budget because each walked
  the whole test tree; they now share one scan, and their assertions are
  unchanged

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Documentation-drift tests (section-scoped pins, live values) —
  evidence: `worker/deno/tests/code_owner_review_off_policy_test.ts:25` —
  reason: fixed in this diff. The pins now use `readRepoDoc` and
  `section(…, "Branch protection and CODEOWNERS depth")` with `flat`. The
  exception sentence is built from `CODE_OWNER_REVIEW_REPOS`.
- **violation** — A code change owes a docs change (the doc claimed a stale
  state) — evidence:
  `docs/security/github-actions-insider-threat-gap-analysis.md:136` — reason:
  fixed in this diff. The Gap bullet now reads "before #5676", in the past
  tense, without the stale line numbers.
- **clean** — Review-enforced rules checked: documentation-drift conditions
  (after the fix above); dummy and "how" tests; nothing existing only for a test
  to read; and check where you insert.
- **clean** — Also checked and compliant:
  - named tests exist;
  - no workflow file changed;
  - each planner outcome (true, false, absent) is tested, and `hardenRepo` is
    tested in two letter cases with a positive control on another repo;
  - the new option defaults off, so the existing turn-off tests still reach the
    step;
  - Australian English, with no swallowed errors.

## Test Plan

- New tests in `worker/deno/tests/repo_settings_harden_test.ts`:
  - `planRepoSettingsHardening - keepCodeOwnerReview leaves code-owner review as the rulesets have it (Issue #5676)`:
    true plans nothing. Absent and false still plan `ruleset-reviews`.
  - `keepsCodeOwnerReview - only VibeCoder, whatever the case (Issue #5676)`:
    these are rejected: a `-fork` suffix, another owner, and another repo.
  - `hardenRepo - code-owner review is left on for VibeCoder, whatever the case, and still turned off elsewhere (Issue #5676)`:
    it drives `hardenRepo` with `--apply` against a fake ruleset service that
    validates each PUT and persists it to a stored ruleset. For VibeCoder, in
    both letter cases, the outcome has no results (nothing planned, applied or
    failed) and the stored ruleset is unchanged, code-owner review still on.
    The positive control on another slug gives one applied `ruleset-reviews`
    result, and the stored ruleset differs only in code-owner review now being
    off.
  - Red before the fix: the file failed to load
    (`does not provide an export named 'keepsCodeOwnerReview'`). Green after it.
  - Red-checked again at the head: with the `!options.keepCodeOwnerReview` guard
    removed, the planner test and the `hardenRepo` test fail. With it restored,
    the whole file passes (119 passed, 0 failed).
- Existing tests edited in
  `worker/deno/tests/code_owner_review_off_policy_test.ts`:
  - "VibeCoder's own main ruleset leaves code-owner review off" now asserts
    `true`. The issue made the old value untrue: "`infra/rulesets/main.json`:
    `require_code_owner_review: true`".
  - The prompt test now pins "**Never** recommend enabling code-owner review on
    any other fleet repository" and the VibeCoder exception inside the Branch
    protection section. The never-recommend rule and the old negative regex are
    both still asserted.
  - New: "the harden planner exempts VibeCoder, whose main ruleset requires
    code-owner review (Issue #5676)". It reads `main.json`'s pull_request rule
    and asserts its `true`. It then runs `planRepoSettingsHardening` over that
    rule: no `ruleset-reviews` step is planned for `stSoftwareAU/VibeCoder`, and
    one is still planned for another fleet repository. It fails with the
    `!options.keepCodeOwnerReview` guard removed.
  - The scanner test is unchanged.
  - Red before the `main.json` flip: the two value tests failed with actual
    `false`.
- Existing test edited in `worker/deno/tests/main_branch_ruleset_test.ts`:
  - The committed-`main.json` test now asserts `true`, for the same issue line.
    The secret-scanning assertion is unchanged.
  - The two drift tests set their own differing committed and live values, so
    they still detect drift.
- Comment-only edits: `worker/deno/tests/codeowners_test.ts` and
  `worker/deno/tests/setup_repo_settings_harden_test.ts`. No assertion changed.
  The header of `worker/deno/lib/codeowners.ts`, the module that test pins,
  now says code-owner review is required on VibeCoder's main and only routes
  review requests elsewhere.
- Existing test edited in `worker/deno/tests/parallel_safety_cap_test.ts`
  (unrequested, see above): the two tests share one memoised whole-tree scan.
  No assertion changed.
- `worker/deno/tests/idle_task_cross_repo_body_refs_test.ts` caught the bare
  `#5676` in the prompt during the first gate run. That was fixed, and it
  passes.
- Targeted runs at the head: the policy, harden and main-ruleset tests gave 140
  passed, 0 failed. Earlier, the harden, setup-harden and scanner tests gave 184
  passed, 0 failed. The policy, cross-repo refs and harden tests gave 127
  passed, 0 failed.
- `./quality.sh` on ea5e596bb, before the test tightening in this pass: "Result:
  PASSED (with skipped checks)". Config integration was skipped (no
  `.config.json`), and so was checkov (not installed).

Not checked:

- No test PR was opened to confirm code-owner enforcement with an approval count
  of `0`.
- The live ruleset was not changed; that is the owner step above.
- CI on the PR has not run yet.
