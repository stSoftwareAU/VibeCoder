# The PR babysitter repairs Dependabot PRs

## Summary

A Dependabot PR with a merge conflict was never repaired, even when it was
approved, green and had auto-merge armed (Issue #6641).

- The fleet PR babysitter now repairs Dependabot PRs: conflicts, outdated
  branches, failed CI and requested changes. It arms auto-merge, so they merge
  once the repository's own gates pass.
- It honours `skip_auto_merge`: such a repository's PRs are repaired, not armed.
- The reviewer's upkeep line now says a conflict is left to the PR babysitter.

## Spec

### Intent and Rationale

- Owner direction (2 January 2027): the babysitter handles Dependabot PRs, and
  they merge automatically once green.

### Essential Design Decisions

- Dependabot is admitted by name in the babysitter, not through
  `fleet_pr_authors`. That list also fills `fleet_pr_slots`, so open dependency
  bumps would hold back new issues, and it grants fleet trust.
- PRs by people, other bots and fork heads stay excluded.
- `skip_auto_merge` applies to every PR the babysitter repairs, not only
  Dependabot's.

### Undiscoverable Facts

- Dependabot stops rebasing a branch once anyone else pushes to it. Where CI
  commits a version bump to each PR, that is every PR, and each merge conflicts
  the others on the version files.

## Test Plan

- `fleet_pr_babysitter_pass_4658_test.ts`: a scan repairs Dependabot's
  conflicting and failing PRs, and skips a person's, a fork's and a clean one.
- `fleet_pr_babysitter_test.ts`: both spellings of Dependabot's login are
  admitted; lookalikes are not.
- `fleet_pr_babysitter_single_push_test.ts`: `skip_auto_merge` arms nothing and
  calls GitHub for nothing.
- `review_fleet_prs_dependabot_test.ts`: the conflict line's new wording
  replaces the old; the rule it covers, no push or comment from the reviewer,
  is unchanged.
