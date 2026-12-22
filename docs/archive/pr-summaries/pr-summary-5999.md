## Summary

Bind saved pre-push inputs to their owning checkout. Authorised dependency
pushes use their own CI cargo checks, configured pre-flight commands and
comparison base, while the claiming checkout retains its saved inputs.

Closes #5999.

## Spec

### Intent and Rationale

- The run-wide hook previously reused one checkout's specification for another
  checkout. Select the inputs before calling the existing `runPrePushGate`.
- Reuse `authoriseCrossRepoTarget`, `repoCiCargoChecks`, the pre-flight registry
  and the existing default-branch and comparison-ref helpers.

### Essential Design Decisions

- Canonical checkout roots distinguish the saved owner from another checkout;
  subdirectory and symlink paths to the owner retain its saved checks.
- `dependencyPrePushInputs` identifies the internal GitHub origin and authorises
  it against the claim's default-branch manifests. Its comparison base comes
  from its own `origin/HEAD`; an unknown dependency base blocks the push.
- The worker supplies a command-only configuration snapshot. The hook uses its
  trusted worker import map and frozen lock, retains inherited credentials and
  disables ambient credential recovery for its `gh` reads. No write grant is
  added. Both selections still use the existing gate and its refusal paths.
- The generated specification lasts for one agent run, so there is no
  deployment-persistent cache migration. Missing ownership/configuration fields
  and failed lookups block rather than reuse another checkout's inputs.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@684ce0443fd4 — since
  2026-12-17T13:52:20Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `discovery-gpu-off.yml` is named without
  a directory and is not a file at the root of main, so it was not checked;
  `pre-push-spec.json` is named without a directory and is not a file at the
  root of main, so it was not checked
- Classification: **actionable**. API review of `cbb4bcd24fc2` / PR #6033 and
  `652fc3c3137e` / PR #5998 found watchdog and credential-isolation changes;
  neither delivers or contradicts this correction. Their behaviour is retained.
- The incomplete entries were resolved: `pre-push-spec.json` is generated in the
  hook's temporary directory, not tracked; `discovery-gpu-off.yml` was verified
  at `.github/workflows/discovery-gpu-off.yml` in **NEAT-AI**, not VibeCoder. No
  `INTENT.md` exists locally or at the reviewed main revision (the contents API
  returned 404).

## Evidence

Backend/CLI change. #5999: Pre-push hook reuses the claiming repository's cargo
checks for dependency pushes.

`worker/deno/tests/pre_push_hook_test.ts::integration: dependency pushes use their own workflow, pre-flight and base (Issue #5999)`
drives installed hooks through real local pushes from two checkout fixtures with
bare remotes. Against unfixed production code, its dependency push failed with
`CI's cargo checks cannot be reproduced locally: .github/workflows/ci.yml` from
the claim's workflow. The same scenario now passes using the dependency's
workflow, `dep.txt` pre-flight and `stable` base. New lint failures,
unverifiable target workflows and failed manifest lookups still prevent the
remote ref from advancing; restoring the target's checks permits the push.

```mermaid
flowchart TD
    P[Push checkout] --> R{Saved checkout root?}
    R -->|yes| S[Saved scan, pre-flight and base]
    R -->|no| A[Existing dependency authorisation]
    A -->|allowed| T[Target scanner, configured commands and default base]
    A -->|refused| X[Push refused]
    S --> G[Existing pre-push gate]
    T --> G
    G -->|failure| X
```

## Test Plan

- Before the verifier correction, the focused `deno task test:unit` run had
  **139 passed** across `worker/deno/tests/pre_push_hook_test.ts`,
  `worker/deno/tests/pre_push_gate_cli_test.ts`,
  `worker/deno/tests/pre_push_target_test.ts`,
  `worker/deno/tests/claude_runner_pre_push_3394_test.ts`,
  `worker/deno/tests/agent_pre_flight_test.ts`,
  `worker/deno/tests/cross_repo_fix_test.ts`,
  `worker/deno/tests/cross_repo_pr_handoff_test.ts` and
  `worker/deno/tests/gh_spawn_test.ts`.
- After the verifier correction, `deno task test:unit` over
  `pre_push_gate_cli_test.ts` and `gh_spawn_test.ts`: **49 passed**. The new
  checkout-path and malformed-spec tests run the real CLI and gate against local
  Git fixtures. Canonical, nested, symlink and nested-symlink paths refuse a
  failing saved pre-flight with its diagnostic, then accept the restored
  prerequisite and produce the expected check output file. A path outside Git
  still refuses with the root-lookup diagnostic. The new tests assert outcomes
  instead of internal gate arguments or invocation counts; credential recovery
  retains refusal, diagnostic and credential-file isolation checks and verifies
  the recovered manifest response.
- Branch outcomes: owner checks retained; dependency checks accepted; target
  pre-flight, lint and unverifiable-workflow failures refused; missing claim,
  invalid origin, undeclared target, unreadable manifests and unknown target
  base refused. CLI tests cover malformed specs, canonical roots and failed root
  resolution. Real Git exercises missing origins and malformed config; malformed
  credential-bearing URLs produce a generic refusal.
- The installed-push regression was observed red before implementation and green
  afterwards. The new credential-recovery refusal was also observed red before
  its guard. Diagnostics tests first reproduced the raw-URL echo and empty
  missing-origin cause, then passed after their fixes.
- Existing behaviour assertions remain. Hook fixtures now supply their owning
  checkout; CLI fixtures carry the required binding/configuration fields and
  expect the canonical current checkout. Standalone ShellCheck fixtures share
  the existing seeded-cache helper so they reach their original assertions.
- `deno task test tests/shellcheck_publication_test.ts`: **8 passed**, including
  both standalone hook entry points in
  `worker/deno/tests/shellcheck_publication_test.ts`.
- Focused formatting, lint and type checks passed. The required new-module
  ledger registration passed all **39** tests in
  `worker/deno/tests/lib_sweep_coverage_test.ts`; the full gate's completeness
  stage also passed. No second implementation of the checkout-selection rule was
  found; no prompt or coding-standard rule changed.
- `./quality.sh < /dev/null`: **PASSED (with skipped checks)** before this
  test-policy correction, including unit tests, type check, formatting, lint,
  completeness, Markdown lint, Mermaid, Semgrep and gitleaks.
- Before this correction, PR-summary validation passed with **0 blocked** and
  **0 not checked**; the summary's Mermaid diagram also passed validation.

## Merge verification

The worker's quality-gate and verifier reruns, hosted CI and code review remain
pending; no push was assigned to this pass.

## Not checked and remaining risk

The gate skipped configuration integration because its prerequisites were
unavailable, and Checkov because the required local binary/image was absent. No
live GitHub dependency push or real Rust toolchain run was performed: the
routing regression uses the existing fake cargo and a raw-manifest `gh` stub,
with real Git hooks, pushes and base comparisons.
