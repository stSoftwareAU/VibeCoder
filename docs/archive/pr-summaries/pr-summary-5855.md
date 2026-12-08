# PR Summary — Issue #5855

## Summary

Decided: the fleet does not use Anthropic batch processing (the Batch API). This
PR records the two reasons the docs were missing (a batch request has no tool
loop, and the Batch API needs a metered API key), adds the condition for
reopening the decision, and deletes the batch helper code and the `batch-api`
command, which no worker run called. The two `MODEL_PRICING` row-order tests
move to `worker/deno/tests/model_pricing_row_order_test.ts`. Closes #5855.

## Spec

### Intent and Rationale

- The owner asked whether batch processing would cut the cost of unattended
  runs. It would not: every worker phase is a `claude` CLI tool loop, which a
  single batch request cannot run, and batch spend would be per-token on top of
  the fixed-price subscriptions the worker routes to.
- The helpers were deleted rather than kept, because no run called them and 7 of
  their 12 phase names no longer exist (Round 1 answer, #5776 deletion rule).

### Essential Design Decisions

- The decision is reopened only when all three hold: a single-request workload
  with no tool loop exists, it can wait up to 24 hours, and the fleet pays for
  Claude through a metered API key. This is the inverse of the three rejection
  reasons, recorded in `docs/MODEL-AND-CACHING.md#when-to-reopen-this-decision`.
- `README.md` lines 174–176 still give only the turnaround reason. They were
  left as they are: the sentence stays true, and the issue scoped the doc edits
  to `docs/MODEL-AND-CACHING.md` and `docs/INTERNALS.md`.
- The example strings that name `batch_api.ts` in
  `worker/deno/lib/llm_usage_detection.ts` and its test stay, as the issue
  allows. They are fixture text and do not read the file.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@8e087310eaef — since
  2026-12-08T00:41:26Z (issue opened). Classification: **actionable**. Because
  the worker's own check was unverified, I listed the commits myself with
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-08T00:41:26Z&path=<file>"`
  for every file the issue names (both `batch_api.ts` files, the three batch
  test files, `mod.ts`, `token_usage.ts`, `provider_auto_runtime.ts`,
  `lib_sweep_coverage.ts`, the ledger, both docs, `README.md`) and for
  `INTENT.md`. None had a commit.
- The decision and its scope were agreed in the issue's Grill-Me rounds (Round 1
  recommendations accepted by default).
- Not checked: the credential type on each production host. The metered-key
  reason rests on the routing code in
  `worker/deno/lib/provider_auto_runtime.ts`, which marks a Claude API-key login
  as `metered` (`api-key-account`) and unavailable for automatic routing.

## Evidence

Backend and docs only; no UI file is touched.

- Deleted: `worker/deno/lib/batch_api.ts`, `worker/deno/commands/batch_api.ts`,
  `worker/deno/tests/batch_api_test.ts` and
  `worker/deno/tests/batch_api_command_test.ts`. `worker/deno/mod.ts` no longer
  imports or registers `batchApiCommand`.
- `worker/deno/tests/batch_api_fable_pricing_test.ts` was renamed to
  `worker/deno/tests/model_pricing_row_order_test.ts`. The comment in
  `worker/deno/lib/token_usage.ts` above the Fable 5.1 row now names that file.
- Both batch entries were removed from `docs/audits/lib-sweep-coverage.json`.
- `docs/MODEL-AND-CACHING.md`:
  - `## Batch API` gives three reasons and gains
    `### When to reopen this decision`.
  - `### What remains in the code` now says nothing remains.
  - Cost lever 6 gives the three reasons and no longer mentions retained
    helpers.
  - The Opus 5.5 pricing paragraph no longer names `estimateBatchSavings`.
  - The provider matrix and table of contents list the new heading.
- `docs/INTERNALS.md`: the Batch API section gives the three reasons and says
  the helpers were deleted; the `batch_api.ts` module-table row is removed.
- `git grep -n "batch_api\|batch-api" -- . ':!docs/archive'` finds no import of
  a deleted file. Outside `docs/archive/` and the historical
  `docs/audits/security-sweep-2182-lib-delta-12a-12c.md`, the remaining hits
  are:
  - the `llm_usage_detection` example strings;
  - the new `mod_test.ts` lines;
  - prose saying the code was deleted;
  - one plain backticked path in `docs/MODEL-AND-CACHING.md`;
  - seven Markdown section-anchor links to the retained Batch API doc sections:
    `#batch-api` at `README.md:176`, `docs/INTERNALS.md:6822` and
    `docs/MODEL-AND-CACHING.md` lines 44, 139, 3828 and 3900, and
    `#6-batch-api-considered-not-wired` at `docs/MODEL-AND-CACHING.md:156`. Both
    sections still exist (`## Batch API` and
    `### 6. Batch API (considered, not wired)`), so these links resolve.

  No Markdown link points to a deleted file, and no text names
  `estimateBatchSavings` or `getBatchEligiblePhases`.

```mermaid
flowchart LR
    Q{Batch API?} --> A[No tool loop in a batch request]
    Q --> B[Needs a metered API key]
    Q --> C[Up to 24h turnaround]
    A & B & C --> D[Not used: helpers and batch-api command deleted]
    D -.reopen only if all three are reversed.-> Q
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — `docs/MODEL-AND-CACHING.md#batch-api` states three reasons
  (turnaround, no tool loop, metered API key) and the reopen condition —
  evidence: `docs/MODEL-AND-CACHING.md` `## Batch API` and
  `### When to reopen this decision` — reviewer: met
- **met** — The four batch files are deleted and `worker/deno/mod.ts` no longer
  imports or registers `batchApiCommand`; `batch-api` is not a registered
  command — evidence:
  `worker/deno/tests/mod_test.ts::mod - createDefaultRegistry has all built-in commands registered`
  — reviewer: met
- **met** — The two `MODEL_PRICING` row-order tests run in a file without
  `batch` in its name, the `token_usage.ts` comment names it, and the two
  `estimateBatchSavings` tests are deleted — evidence:
  `worker/deno/tests/model_pricing_row_order_test.ts` — reviewer: met
- **met** — Both batch entries are removed from
  `docs/audits/lib-sweep-coverage.json` — evidence:
  `docs/audits/lib-sweep-coverage.json` — reviewer: met
- **met** — `docs/MODEL-AND-CACHING.md` and `docs/INTERNALS.md` no longer
  describe retained helpers or a `batch-api` command; no link to a deleted file
  and no `estimateBatchSavings` / `getBatchEligiblePhases` text outside
  `docs/archive/` and `docs/audits/` — evidence: `docs/MODEL-AND-CACHING.md`
  `### What remains in the code`, `docs/INTERNALS.md` Batch API section —
  reviewer: met
- **met** — Out of scope: no batch adoption and no other cost lever changed —
  evidence: the diff touches no caching, effort or per-phase model setting —
  reviewer: met

## Test Plan

- `worker/deno/tests/mod_test.ts`, test "mod - createDefaultRegistry has all
  built-in commands registered":
  - Added `assertEquals(commands.includes("batch-api"), false)`.
  - Red before the deletion: with only this assertion applied, the test failed,
    because the registry still held `batch-api`.
  - Green after the deletion.
  - The command-count expectation changed from 165 to 164, because the issue
    removes the `batch-api` command. Every other command assertion in that test
    is unchanged.
- `worker/deno/tests/model_pricing_row_order_test.ts`, renamed from
  `batch_api_fable_pricing_test.ts`:
  - The two row-order tests keep their helper and assertions unchanged; only
    their titles and the file header changed.
  - The two `estimateBatchSavings` tests were deleted with the function they
    tested. This is genuinely removed functionality: no caller of
    `estimateBatchSavings` remains anywhere in `worker/deno`.
- `worker/deno/tests/batch_api_test.ts` and
  `worker/deno/tests/batch_api_command_test.ts` were deleted with the module and
  command they tested. Nothing in the worker imports either any more.
- Targeted run, `deno task test:unit` over these files: the row-order and
  `mod_test` files, `llm_usage_detection_test`, `token_usage_test`, the
  lib-sweep coverage and ledger tests, and `sweep_drift_command_test`. Result:
  178 passed, 0 failed.
- `deno task test:unit` over every test that reads `docs/MODEL-AND-CACHING.md`,
  including `worker/deno/tests/docs_provider_matrix_test.ts`: 207 passed, 0
  failed.
- `./quality.sh < /dev/null` on `7b97117d34` (the code is unchanged since):
  passed, with config integration skipped because `.config.json` is absent and
  checkov skipped because it is not installed. Every other stage passed, deno
  tests included.
