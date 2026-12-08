## Summary

The fleet PR babysitter's repair agent now gets a read-only token that also
reaches the PR's same-owner cargo git dependencies, when the babysitter App
installation reaches them. Before this change, the token covered only the PR's
own repository (Issue #4572). Cargo in the repair container therefore could not
fetch a private sibling crate, and the pre-push gate's `cargo clippy --locked`
failed every conflict repair on such a PR. Each failure made the babysitter pass
exit 1, so GRQ-health showed Fleet PR Babysitter:GRQ-23 as red. Closes #5704.

## Spec

### Intent and Rationale

- `stSoftwareAU/GRQ-AutoTraderBackTesting` PRs #554 and #558 add git
  dependencies on the private `stSoftwareAU/GRQ-AutoTrader`. The babysitter App
  installation already reaches that repository; only the agent token's
  per-repository scope kept cargo out.
- The token stays read-only, and every permission GitHub grants is still checked
  as `read`. It widens only to repositories that are in the PR's owner, are
  named as git sources in the clone's Cargo files, and are already in the App
  installation.

### Essential Design Decisions

- `worker/deno/lib/cargo_git_dependency_repos.ts` reads the `Cargo.toml` and
  `Cargo.lock` of every cargo project that `findProjectManifests` finds. It
  matches only lock `source = "git+…github.com/…"` lines and manifest
  `git = "…github.com/…"` entries. Other GitHub URLs, such as `repository` or
  `homepage`, never widen the token.
- `startBabysitterAgent` lists the installation's repositories only when the
  clone names such a dependency, so a repair without one makes no extra API
  call. A dependency outside the installation is named in the log and left out,
  and its fetch fails as before.
- `mintBabysitterAgentToken` takes the extra repositories as an optional
  argument. Existing callers, including the review verifier, mint exactly as
  before.

### Undiscoverable Facts

- Observed on GRQ-23 on 2026-12-01: the passes that started at 2026-11-30T21:30Z
  and 2026-12-01T03:03Z both ended with
  `AggregateError:
  One or more PR repairs or scans failed`. The cause was
  `git fetch
  https://github.com/stSoftwareAU/GRQ-AutoTrader` exiting 128
  inside the in-container `cargo clippy`.

## Evidence

- `deno test --allow-all tests/fleet_babysitter_app_test.ts
  tests/cargo_git_dependency_repos_5704_test.ts
  tests/github_app_installation_permissions_4572_test.ts`:
  27 passed, 0 failed.

## Acceptance Criteria

- [x] A clone whose `Cargo.lock` names `github.com/<owner>/<dep>` gets a token
      scoped to `[repo, dep]` when the installation reaches it.
      `worker/deno/tests/fleet_babysitter_app_test.ts`: "agent token also
      reaches the clone's same-owner cargo git dependency the installation
      reaches".
- [x] Other owners and repositories the installation can't reach are excluded,
      and a log line names them. Same test, plus
      `worker/deno/tests/cargo_git_dependency_repos_5704_test.ts`.
- [x] A clone with no cargo git dependency mints as before and makes no extra
      API call. "agent token stays on the PR's repository when the clone has no
      cargo git dependency".

## Standards Review

- TDD: both new test files were written and seen failing (type check: the module
  and option did not exist) before the implementation.
- KISS: one small parser module and one helper. No new configuration.

## Test Plan

- CI unit shards and markdownlint.
- After merge, the next babysitter pass on GRQ-23 retries the
  GRQ-AutoTraderBackTesting conflict repairs, and the in-container cargo fetch
  succeeds.
