# Issue #5849: check the launched agent's credentials across renewals

## Summary

Closes #5849

PRs #5894 and #5902 delivered all but one acceptance item, which waited on
#5879: checking the real launch and renewal path with synthetic credentials.
#5879 is now closed. This adds that check and corrects two documents.

- One test starts a stub agent through the production runner, in its real Linux
  namespace, against a fake GitHub. That single process sees three write tokens
  in turn while a synthetic App key and `hosts.yml` stay out of reach. Every
  renewal asks for the same repository and permissions as the first pair.
- THREAT-MODEL R11 said the mask does not apply in a container. It does on a
  claimed-issue run with a configured GitHub App, and a launch without it is
  refused. The containment gap analysis still called #5879 pending.

R9 and R11 stay open. The selected provider credential is readable by the agent
that uses it, and a run without a GitHub App still reads the staged credential.

| Required by the issue | Evidence |
| --- | --- |
| Two renewals in one running agent | the new test; `agent_run_credential_transport_5879_test.ts` for real `git` calls |
| Read token stays read-only, write token stays on its repository | the new test; `agent_run_credential_5879_test.ts` refuses a wider renewed token |
| An old `GH_TOKEN` does not override renewal | `agent_run_credential_transport_5879_test.ts` |
| No fallback to a personal token | the same file, after a permanent failure; `agent_run_credential_spawn_5879_test.ts` refuses the launch when no token can be minted |
| App key unreadable | the new test and `agent_credential_mask_5879_test.ts` |
| Fleet container launch, live GitHub | not checked |

## Spec

### Intent and Rationale

- Each property had its own test, but none watched one launched, masked agent
  through a renewal. A mask that pinned the first token file would have passed.

### Essential Design Decisions

- GitHub's clock in the test runs behind, so real renewals fall one second
  apart. The production timers are used unchanged.

### Undiscoverable Facts

- The mask cannot be tested as root, which can read a directory of any mode.

## Evidence

- As an ordinary user: 9 passed, and 3 live tests skipped for lack of a fleet
  container. As root, where the mask is unavailable, the new test fails with
  "readable", so it does detect a missing mask.
- The earlier evidence is in this file's history and in PR #5902.

## Test Plan

- [x] `credential_isolation_5849_test.ts`, threat model and containment docs tests
- [x] `deno fmt`, `deno lint`, type check, Markdown lint
