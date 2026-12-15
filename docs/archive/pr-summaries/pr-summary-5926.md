# PR Summary — Issue #5926

## Summary

Add Rust memory-safety depth to the security-scan taxonomy and a
repository-wide variant search after Phase 3 refutation. Confirmed variants
belong to the same finding and issue, not separate issues.

Closes #5926.

## Spec

### Intent and Rationale

- Check Rust-specific unsafe operations only when the Phase 1 inventory
  records Rust sources.
- Find sibling instances of confirmed flaws without increasing issue count.

### Essential Design Decisions

- Reuse the existing stack-gated taxonomy and Phase 3 refutation procedure.
- Keep variants subject to static evidence, deduplication, suppression and
  severity-gated independent verification. Preserve the primary finding ID
  and existing issue-body format.
- Prompt only: no worker, dependencies, configuration or scan-type changes.

### Undiscoverable Facts

None.

## Evidence

Read AGENTS.md, CODING-STANDARDS.md (PR Summary and Evidence), and the
existing security-scan prompt. The edited document is
`prompts/security_scan/prompt.md`.

Compared the committed prompt against main: removing the two new sections
restores the original prompt byte for byte. Verified all requested Rust
operations are present, the Rust-source gate is explicit, variant search
follows refutation before severity recalibration, and its instructions
require one issue for the confirmed variants. No UI changes.

## Acceptance Criteria

- **met** — Rust memory safety is stack-gated and covers the requested unsafe,
  FFI, memory, concurrency, panic and overflow checks, with concrete static
  reachability evidence.
- **met** — Search for variants after refutation and record confirmed
  locations in the same issue, with the existing verification rules.
- **met** — Short prompt-only implementation; 32 added lines, no worker code,
  new scan type or configuration. Existing prompt tests and drift checks:
  CI not yet verified — remaining: merge-verification-only.

## Test Plan

- Existing security-scan prompt tests, prompt fence and drift checks in
  normal Quality CI; no new test harness or production code.
- No tests were executed locally: implementation used the GitHub connector
  and has no repository checkout with the Deno test environment.

## Merge verification

Quality CI and independent review pending. Do not merge until required
checks pass.
