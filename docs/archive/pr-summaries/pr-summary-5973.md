## Summary

Replaced permissive provider-directory copying with explicit token and subscription-login provisioning. Container plans require staged provider sources, and the production command rejects enclosing or aliased credential mounts. Part of #5973.

## Spec

### Intent and Rationale

- Arbitrary JSON and bare-key backups bypassed the old content-based copy checks. Provisioning recognised inputs removes that copying route.
- Keep existing trusted provider selection, pool rotation, fallback and recovery. Per-agent provider/account and state isolation remains unfinished.

### Essential Design Decisions

- `stageSelectedProviderCredentials` owns provisioning: recognised selected-file entries; without an API credential, supported Codex/Gemini subscription fields; host-written pool metadata. JSON is serialised after projection so duplicate keys cannot retain a second account.
- `buildContainerLaunchPlan` refuses missing/original-pool provider sources. `buildLaunchPlanForCommand` canonicalises bind sources through `assertProviderMountIsolation`, including read-only and enclosing mounts.
- A container-wide provider pin would prevent Quorum's concurrent, explicitly selected providers (`quorum_orchestrator.ts`, `claude_runner.ts`). This increment keeps that supported orchestration and records the missing per-invocation boundary below.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@684ce0443fd4 — since 2026-12-15T19:18:52Z (issue opened) — NOT verified: `THREAT-MODEL.md` is named without a directory and is not a file at the root of main, so it was not checked
- Classification: **partially superseded**. API inspection of the correct `docs/THREAT-MODEL.md` path, recent commits and merged PRs #5988/#6044 confirmed delivered pool staging, host ranking and relaunch/recovery. The intervening GitHub-authentication changes do not authorise reverting those controls. Root `INTENT.md` is absent; its recent commit query was empty.
- Synthetic tests exercise filesystem provisioning and production launch plans. They do not execute the resulting container or establish live enforcement.

## Evidence

- Security regression: `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: provisioning excludes arbitrary JSON and bare credentials beside selected subscription login material` failed on `origin/main` (`684ce044`) in a disposable checkout: `alternate-account` and `auth.json.bak` were staged. The same identifier passes at the head.
- The original arbitrary-file backup trigger is closed with no trivial filename/content bypass through the changed copy path: it no longer copies arbitrary files, projects recognised login fields and serialises them to remove duplicate-key content. The broader exposure to other enabled providers and shared agent state remains open.
- `worker/deno/tests/provider_launch_mounts_5973_test.ts` checks read-only/writable enclosing mounts, traversal after a missing component, symlink aliases, invalid staged sources and production-boundary refusal/cleanup, with an allowed plan control.
- `worker/deno/tests/provider_credential_stage_5973_test.ts` initialises a real Codex home from the projected synthetic seed and checks ChatGPT mode; the Gemini adapter accepts the projected refreshable login.
- #5973: Keep unselected provider credentials outside the agent container during launch and recovery (R9). #5972: Unattended holiday completion regression: prove approved batches finish safely without human babysitting (closed); its existing harness now checks JSON and bare-key backups during relaunch and concurrent cleanup.
- Backend/CLI change; no visual surface changed.

```mermaid
flowchart LR
    Pool[Trusted host provider pool] --> Stage[Recognised inputs per enabled provider]
    Stage --> Check[Canonical bind-mount checks]
    Check --> Launch[Container launch plan]
    Launch --> Gap[Remaining gap: enabled providers and state shared]
```

## Acceptance Criteria

- **missing** — Give the agent only the selected run's necessary provider access. Exclude unselected credentials and other runs' state from all agent-visible mounts and launch inputs. — reason: each enabled provider still has its selected access mounted, and the agent-state volume remains shared; the per-agent launch boundary is not implemented.
- **missing** — Never fall back to a less isolated process or expose the full pool to recover. — reason: this increment preserves existing orchestration and prevents original-directory mount fallback, but does not establish the requested per-invocation provider boundary through provider switches and recovery.
- **missing** — Exercise the production launch plan across supported runtimes, provider changes, concurrent runs, restart and cleanup. Confirm the intended harmless operation still succeeds. Fail if a second credential is exposed even through read-only mounts. — reason: existing pool/runtimes/relaunch fixtures and new backup/mount checks pass, but the requested single-provider boundary and isolation of concurrent agent state are still missing.

## Test Plan

- Added provisioning regressions in `worker/deno/tests/provider_credential_stage_5973_test.ts`: JSON/bare backups, alternate-account fields, duplicate JSON keys, API-plus-subscription exclusion, ambiguous credentials, invalid subscription fields and login initialisation. The cited backup test was observed red on base and green at head; the duplicate-key case was also observed failing before serialisation and passing afterwards.
- Edited existing staging expectations: arbitrary notes no longer belong in the stage, regardless of size. Original host files remain present. Login assertions preserve parsed credential fields rather than byte formatting; byte preservation could retain duplicate JSON keys. Existing token selection, subscription, pool metadata, rotation, bounded-input and cleanup checks remain.
- Updated launch fixtures and mount assertions to supply staged paths in `worker/deno/tests/container_launch_test.ts`, `worker/deno/tests/container_image_provider_set_test.ts`, `worker/deno/tests/container_extension_launch_test.ts`, `worker/deno/tests/container_containment_test.ts`, `worker/deno/tests/containment_docs_test.ts`, `worker/deno/tests/credential_isolation_5849_test.ts`, `worker/deno/tests/multi_provider_credentials_test.ts` and `worker/deno/tests/recovery_authority_4417_test.ts`. Read-only mode, enabled/disabled provider coverage, runtime controls and recovery-authority assertions remain.
- Targeted `deno task test:unit` run: **182 passed, 0 failed**. `deno task test` on `worker/deno/tests/multi_provider_credentials_test.ts` and `worker/deno/tests/container_containment_test.ts`: **32 passed, 0 failed, 1 ignored** (live container test not enabled).
- Targeted formatting, lint and type checks passed. Full `./quality.sh` has not run yet.
- An earlier attempt to target `test:integration` selected the whole integration set and reached its 600-second timeout. It is not reported as passed; the intended touched integration files were then run directly as above.

## Merge verification

CI and the full local quality gate have not yet been verified.

Skipped/not checked: per-agent provider/account and state isolation remains unfinished; no live-runtime enforcement verification or CI result is claimed.
