# Refuse a container run when the worker's GitHub credentials cannot be hidden

## Summary

Closes #5879

Earlier pull requests delivered the two tokens per run, their renewal and
revocation, and the mask that hides the App key, the worker's `gh` config and
other runs' tokens from the agent. One gap was left in code: when the mask could
not be verified, the worker warned and launched the agent anyway, able to read
all three.

In a container, which is how the fleet runs, that launch is now refused and the
run's two tokens are revoked. This costs no working host a run: since #5973 a
container launch already refuses unless the same kind of namespace works. A host
run outside a container still warns and continues.

## Acceptance check against main

| Requirement | Where it is met |
| --- | --- |
| Write token for the issue's repository only; read-only token for the installation; scope, repository ID, permissions and expiry checked | `agent_run_credential_5879_test.ts`, `agent_run_credential_repo_id_5879_test.ts` |
| Clone, fetch, push, issue and pull request calls, permitted workflow edits; push elsewhere refused with 403 | `agent_run_credential_transport_5879_test.ts` |
| Renewal over two expirations in one running agent; retry, revoked token, outage, concurrent runs, cancellation | `agent_run_credential_5879_test.ts`, `agent_run_credential_probe_5879_test.ts`, `agent_run_credential_rejected_marker_5879_test.ts` |
| App key, shared login, staged `hosts.yml` and other runs' tokens unreadable | `agent_run_credential_spawn_5879_test.ts`, `agent_credential_mask_5879_test.ts`, and this change |
| Fails closed, with work kept | `agent_run_credential_spawn_5879_test.ts`; `unattended_holiday_orchestration_5989_test.ts` |
| Changes reach the default branch only through a pull request | `agent_default_branch_check_5879_test.ts` warns before launch; the owner confirmed on 23 December that `main` has the rule |
| Threat model R11, containment and authentication docs | Updated here for the refusal |

## Spec

### Intent and Rationale

- The issue asks for the App key and broader tokens to be inaccessible and for
  failures to close. A warning satisfied neither.

### Essential Design Decisions

- The refusal applies only in a container, detected as the provider boundary
  detects it. A developer's own machine keeps the warning, because it may have
  no user namespaces at all.
- A working directory inside the credential root, which left other runs' tokens
  unmasked with only an information line, is refused in a container too.

### Undiscoverable Facts

- No live GitHub 403 and no Docker or Podman launch was observed. The issue puts
  live evidence in #5987.

## Evidence

Backend and documentation change only.

## Test Plan

- `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`: a new case runs
  the real launch as a container twice. With an `unshare` that loses only the
  App key's mask, the launch is refused, the agent never starts and both tokens
  are revoked. With a working one, the agent starts and reads the key as empty.
  Before the change the first run launched the agent.
