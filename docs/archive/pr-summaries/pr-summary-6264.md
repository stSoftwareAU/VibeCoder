## Summary

Closes #6264 under its unavailable-run reporting allowance. Added a bounded,
one-off 28-cell comparison across eight public Rust/Deno implementation and CI
repair tasks, with distinct production controls and seeded assignment order.
Production routing and reviewer defaults remain unchanged.

Each language has an independent reference preflight. Malformed Deno edits score
incorrect and receive at most one repair. Strict matched aggregation requires
observed model and effort; a separate effort-unverified group aggregates scored
answers with matching models and missing effort. Unknown models and fallbacks
are excluded from both groups.

## Evidence

- #6264: Compare Opus 5.6 Medium, High and Xhigh on matched implementation and
  CI repairs (issue read during this review fix).
- `evals/opus_effort/comparison-review-6308.json`: corrected bounded run
  returned 2. Deno preflight passed; 14 cells attempted subscription proof and
  reported "Claude subscription proof unavailable in the isolated invocation
  environment". Rust containment was unavailable and blocked its 14 cells. No
  model answer or correctness comparison is claimed. The earlier
  `comparison-20261228.json` remains historical evidence of the former global
  blocker.
- Reused contained execution, retired-path scoring, subscription provider,
  recorded replies, seeded ordering and telemetry. No added service or CI stage.
- Read and updated Frozen protocol, scoring and observed-result sections in
  `evals/opus_effort/README.md`. The protected parent's existing
  privileged-field test now requires rejection of both admin and the existing
  user role; its test name remains required by `scoreTestOutput`, so no new
  output name is needed.

## Test Plan

- `worker/deno/tests/opus_effort_test.ts`: assignment/replay, provenance,
  independent aggregation, repair, deadlines, language-specific preflight and
  invalid JSON/empty files/disallowed paths. Existing unavailable-executor test
  now supplies decodable JSON to reach that executor. Historical record parity
  retains all prior fields, excluding only the newly added aggregate field.
- `worker/deno/tests/capability_security_eval_4368_test.ts` and
  `worker/deno/tests/capability_security_eval_container_test.ts`: existing
  caller regression coverage. Targeted run passed 34 tests with one containment
  test ignored because the containment image is not configured.
- Deno type check passed for comparison and its tests.
- The preflight regression failed against the reviewed implementation: zero
  provider calls versus 14 expected. The malformed-input regression was also
  rerun against the reviewed commit with the real decoder: actual null/null,
  zero repairs and unavailable versus expected false/false, one repair and
  matched. Both pass with the fixes. These reproduce defects introduced by this
  PR, rather than claiming a red run on main, which predates this comparison
  module.
- `./quality.sh < /dev/null` passed with config integration and Checkov skipped.
  Changed-file formatter, lint and type checks passed. The final targeted
  `deno task --cwd worker/deno test:unit tests/opus_effort_test.ts
  tests/capability_security_eval_4368_test.ts
  tests/capability_security_eval_container_test.ts`
  run passed, with the image-dependent integration test ignored. The real Rust
  same-role acceptance probe is added there but was not executed on this host.
- Branch outcomes: invalid edits remain matched incorrect with a repair; valid
  edits reaching unavailable execution stay unscored; per-language failures
  block only their cells; effort-unverified correct and incorrect rows, unknown
  costs, fallbacks and unknown models have independent aggregate expectations in
  `worker/deno/tests/opus_effort_test.ts`.

## Limitations

Live candidate generation, observed effort, quota, comparable cost and real Rust
containment acceptance remain unmeasured. The container integration test is
ignored without its configured image. This synthetic single-host sample cannot
choose a cheapest reliable effort or establish fleet-wide effects.
