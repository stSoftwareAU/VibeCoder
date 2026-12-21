## Summary

Part of #5776

Apply the replacement rule across repositories through the shared coding guidelines, independent review brief and existing idle scans. A completed replacement removes the superseded implementation, including unreachable copies. Preserve current contracts and safety tests.

## Spec

### Intent and Rationale

Agents can copy retired paths from neighbouring code. Git preserves those paths for historical reference.

### Essential Design Decisions

Use the shared core layer so the same rule reaches every repository and provider. Keep checks scoped to approved replacements. Existing scans retain their ownership and deduplication rules.

### Undiscoverable Facts

None.

## Evidence

Read the coding principles and PR summary guidance in CODING-STANDARDS.md and updated the coding principles. Both prompt tests failed on the base and passed after the edit using the isolated production layer selector and real templates. The partial checkout lacked the complete worker dependency graph. Five synthetic fixture cases passed and both test files passed Deno lint. The fixture inventory models retired paths explicitly and cannot detect arbitrary source changes.

## Test Plan

- Run the worker suite including retired_implementation_test.ts in CI.
- Run `deno test evals/retired_paths/retired_paths_test.ts` for the synthetic controls.

## Acceptance Criteria

- Shared implementation and review guidance and scoped audit recommendations implemented.
- Partial coverage of offline evaluation. Real agent comparisons, telemetry, downstream migration inventory and deployed fleet verification remain open in #5776. No savings claimed.
