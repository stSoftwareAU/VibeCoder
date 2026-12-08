# 🧪 Test-Audit Scans — Operator Manual

This document is the operator-facing reference for the Vibe Coder's LLM-driven
test-quality audit. The intent is documented in the parent issue and the
sub-issues that built it: the template and prompt and this manual.

The test-audit scan is **template #3 of the idle-task framework** — the generic
mechanism for "things the worker does when no claimable work exists". The
framework owns filing, dedup, label discipline, and claim routing; this document
covers the test-audit-specific behaviour layered on top. See
[`docs/IDLE-TASK-FRAMEWORK.md`](IDLE-TASK-FRAMEWORK.md) for the framework manual
and the lifecycle diagram common to every template, and
[`docs/BEST-PRACTICES-SCAN.md`](BEST-PRACTICES-SCAN.md) for the sibling template
that this manual mirrors structurally.

For the **agent-facing** rules (label policy, suppression syntax, trigger
summary) see
[DESIGN-PRINCIPLES.md → Test-audit scans](../DESIGN-PRINCIPLES.md#test-audit-scans-template-3).

## Testing scope — 12 November 2026

A broader search for inadequate tests is a separately requested investigation.
Assess the current feature's positive, negative and boundary cases in its own
implementation and review; protect unrelated features with their deterministic
regression tests. A later diagnosed bug gets a failing regression test before
its fix. Explicitly requested or configured audits remain separate work.

**Opt-in (Issue #5096):** `test-audit` is registered but **opt-in**, so it is
not automatic idle work. The opt-in set is `OPT_IN_IDLE_TASK_TEMPLATES` in
[`worker/deno/lib/idle_task_opt_in.ts`](../worker/deno/lib/idle_task_opt_in.ts).
The idle tick's random pick and cadence bias, and the bulk seed sweeps
(`add-repo:`, `seed-idle-tasks:`, `create-all-idle-task-wrappers` and
`raise-all-idle-tasks`), leave it out unless the owner's `.config.json` names
it.

- **To enable automatic runs**, name it in `.config.json`: a positive
  `idle_task_template_weights` entry for `test-audit`, or a `test-audit` entry
  under `idle_task_cadence.templates`. No new config key is involved.
- **To request one run explicitly**, use any of these. Each still works when the
  template is not enabled:
  - `raise-single-idle-task --template test-audit --repo owner/repo` files or
    reuses the existing wrapper, preserving its scope, and stamps the final line
    of its body with `<!-- vibe-idle-task-requested -->`;
  - a human (non-fleet author) files an issue titled `Run a test-audit scan`;
  - a trusted owner applies `work-on` to the wrapper; both content integrity and
    live label-adder trust must pass, excluding fleet accounts;
  - the `work-on-issue` CLI on a wrapper is not gated.
- **Claim gate.** When the main loop claims a `test-audit` wrapper authored by a
  fleet account, without a verified owner request, config authorisation or a
  body ending with the requested marker, the route closes the wrapper with an
  explanatory comment and does not run the scan. This stops existing or
  label-backfilled fleet wrappers from bypassing the opt-in. An unknown author
  is treated as not requested.

The prompt states this boundary. Changing the prompt does not disable the filer;
the opt-in is enforced by the config and the claim gate described above.

## Design intent — Static Test-Suite Maintainability and Coverage-Gap Audit

The test-audit scan is an **evidence-backed static review** of the repository's
test suite, performed entirely by Claude. It is a **static test-suite
maintainability and coverage-gap audit** — it reads and reviews test source and
cross-references public symbols, but does **not** execute the tests, so it never
claims dynamically measured execution coverage. The orchestrating prompt at
[`prompts/test_audit/`](../prompts/test_audit/) instructs Claude to read the
test tree, apply the **thirteen audit checks**, and file each surviving finding
as its own GitHub issue. ("Test Audit" remains the short display name.)

The audit reviews three complementary concerns in **one** run, using the same
deduplication, severity, stable-ID and finding-limit rules (never a parallel
report):

- **Test maintainability** (checks 1–6 and 8–11) — tests that get in the way of
  refactoring (the ten **test-maintainability smells**). Checks 8–10, added from
  v7 onward, cover mocked state objects, near-duplicate test bodies, and tests
  of framework guarantees; check 11, added in v12, covers tautological
  assertions.
- **Potential behavioural coverage gaps** (check 7,) — public API functions
  where no test directly references the symbol and no reviewed test provides
  clear indirect behavioural coverage. A static `deno doc` pre-pass over the
  Deno / TypeScript public API surface feeds Claude a verified static starting
  list via the `{{COVERAGE_GAPS}}` prompt input; Claude confirms each and
  supplements the non-Deno languages.
- **Unit-suite classification** (checks 12–13) — unit tests that mutate
  process-wide state, or whose shape shows they must wait on the clock, and so
  belong behind a seam or in the integration suite. Both are static,
  source-shape checks: the audit never runs a test, so it never reports a
  measured or estimated duration. Files already on the repository's
  parallel-unsafe manifest are known debt and excluded from check 12; files the
  repository declares as script-driving suites — on the integration-test
  manifest, or named as one the every-change gate runs deliberately with a
  reason — are excluded from both. Each is reported as a single finding listing
  the affected files, so a suite-wide habit cannot become an issue per file.

The scan exists to flag tests that get in the way of refactoring. The guiding
distinction is **behaviour versus implementation — the WHAT/HOW heuristic** — an
informal project heuristic, not established industry taxonomy:

An assertion should fail when a supported behaviour, invariant or contract
regresses, not when a safe restyle or private refactor changes its incidental
shape. For UI/PWA tests, this follows Playwright's
[user-visible behaviour guidance](https://playwright.dev/docs/best-practices)
and Testing Library's
[guiding principles](https://testing-library.com/docs/guiding-principles/). The
audit checks whether a test's maintenance cost buys that confidence; static
coverage gaps are candidates for review, never a test-count target.

- **Behaviour-based test (good), called a WHAT-test in this audit.** Asserts on
  externally observable behaviour or outcome — the function's return value, the
  side effect a caller can see, the exit code, the persisted record. It does not
  care _how_ the function arrived at the answer.
- **Implementation-coupled test (flagged), called a HOW-test in this audit.**
  Depends on incidental implementation details — call order, which private
  function ran, which mock was invoked in which sequence, the source text of the
  function under test.

The normative rule is **Dummy tests and "how" tests are refused** in
[CODING-STANDARDS.md](../CODING-STANDARDS.md#dummy-tests-and-how-tests-are-refused):
reviewers refuse dummy tests and HOW-tests as blocking findings on a pull
request, and this scan finds the ones already on the default branch.

A bubble-sort → quick-sort or TypeScript → Rust rewrite must keep passing the
same behaviour-based (WHAT) tests. Tests that need to change because the
implementation changed — even though the behaviour did not — are
implementation-coupled (HOW) tests, and they are exactly what this scan flags.

**Rewrite or delete are both valid resolutions.** A counter-productive test
should never have been written, so deleting one is an acceptable PR outcome.
Each filed finding names _both_ resolutions: rewrite the test to assert
observable behaviour, or delete it.

**Language-agnostic — no bucket.** Unlike the best-practices scan, the
test-audit scan has no bucket. A single run inspects every test ecosystem
present in the repo: Deno/TypeScript, JavaScript, Rust, Java, Go, Python,
shell/BATS, Cypress, and Playwright. This makes it structurally closer to the
`security-scan` template (single prompt, language-agnostic) than to the
bucket-scoped best-practices template.

**No linters or test runners are invoked.** The scan is read-only static review.
It must not execute repo code — no `deno test`, `cargo test`, `pytest`, `bats`,
`npm test`, etc. The only `gh` calls it makes are `gh label create` (defensive),
`gh issue create` (file a finding), and `gh issue edit` (correct an issue just
filed).

From v8 onward the prompt opens with the shared
[Phase 0 — Adapt to the project](IDLE-TASK-FRAMEWORK.md#phase-0--adapt-to-the-project)
stanza: the repo's own documented testing conventions are read before any check
is applied, and a **documented** convention beats a check. An unsafe convention
is filed as a finding against the convention itself.

## The thirteen audit checks

Phase 2 of the prompt walks every inventoried test file against checks 1–6 and
8–11 (the **test-maintainability smells**), then cross-checks every public
function (enumerated in Phase 1b) against the test suite for check 7 (a
**potential behavioural coverage gap**). A missing test is not itself a test
anti-pattern, and neither is a unit test sitting in the wrong suite, so the
combined checklist is the _thirteen audit checks_, not "thirteen anti-patterns".
A finding is only valid when Claude can cite a specific file/line-range in the
current source tree.

| #  | Audit check                                                     | What it flags                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1  | **Implementation-coupled assertions**                           | Call-order assertions, mocks of internal calls, assertions on private functions or the AST/source text of the function under test. Also flag exact CSS values, pixels, class names, DOM shape or component names that break on a safe UI redesign. Interaction and visual assertions are legitimate when the interaction or appearance is an explicit contract and the baseline is reviewable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2  | **Source-text greps as assertions**                             | Tests that grep the source file for a pattern (`grep -qE '^foo\(\)' src/foo.sh`) instead of running the code. Any rename breaks the test without a real regression. A test that regex-matches a stylesheet's (`.css`/`.scss`) selectors or property values counts too — a layout claim needs a headless-browser check that measures rendered boxes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 3  | **Performance / timing assertions in unit tests**               | Wall-clock thresholds inside unit tests (`expect(elapsed).toBeLessThan(100)`), and ratios of two wall-clock readings (time the work at N and 4N, fail above k times) unless the repository's own testing standard explicitly allows ratio tests. Flaky across machines; performance belongs in a dedicated benchmark. Fix: assert the output on the hostile input, or count deterministic work through an injected counter and assert it grows linearly.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 4  | **Benchmarks in the unit-test runner**                          | A test that iterates `10_000` times or measures throughput and asserts only that the loop finished. Slows the suite, adds no correctness signal.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 5  | **Unexplained or unjustified expected values**                  | A literal value is _not_ a smell merely because it is hard-coded (`addGST(100) === 110` is fine). Flag values copied from the current implementation's output, unexplained/non-obvious, not independently derived from a requirement, or updated whenever the implementation changes. Every bullet is about a _literal_; an expected value recomputed at test run time is check 11.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 6  | **Snapshot / golden tests with no reviewable baseline**         | Unreviewable snapshot or golden-master baselines — an opaque blob no human will diff, so `--update-snapshots` silently ships bugs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 7  | **Potentially untested public API**                             | Public API functions where no test directly references the symbol and no reviewed test provides clear indirect behavioural coverage — a statically detected candidate, not a measured-coverage claim. The maintainability checks flag tests that obstruct a refactor; this one flags public behaviour that may have no safety net. Test helpers, trivial accessors, and functions covered indirectly through a tested caller are excluded. The fix is to _add_ a behaviour-based (WHAT) test (never auto-written — the scan is issue-only).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 8  | **State and value objects replaced by mocks** (from v7 onward)  | A data model, DTO, entity, or state object mocked instead of constructed for real. Mocking state hides field-name typos, missing required fields, and constructor validation — the bugs most worth catching. Mocks belong at boundaries (network, DB, filesystem, clock, SDK, LLM); a plain data object is not a boundary. Severity **high**. Fix: build the real object, adding a builder/factory helper if construction is painful — that pain is design feedback, not a reason to mock.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 9  | **Near-duplicate test bodies** (from v7 onward)                 | Two or more tests with identical setup, structure, and assertions differing only in one input literal and its expected output — the canonical shape of generated test bloat. Fix: one data-driven test (`t.step` over a table, `@pytest.mark.parametrize`, `test.each`, PHPUnit `#[DataProvider]`, a Go table-driven subtest). Severity **low–medium** (maintenance drag, not a hidden bug). The scan stays silent when the tests genuinely differ in setup, assertions, or mock configuration.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 10 | **Tests for framework or language guarantees** (from v7 onward) | A test that would still pass if every line of the project's own code were deleted and only framework/stdlib defaults remained: the validation library validates, the ORM commits, the router 404s, a constructor assigns its arguments, a constant equals its literal, a function rejects input the type system already forbids. Severity **low**. Fix: delete it, or replace it with a test of the project logic sitting on top.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 11 | **Tautological assertions** (from v12 onward)                   | An assertion whose expected value is derived _inside the test by the same computation the code under test performs_ — a mirrored `reduce`/`map`/loop, a hand-built snapshot assembled the implementation's way, or a constant asserted equal to itself. It passes by construction, survives every refactor, and can never disagree with the implementation, so it is invisible to check 1 (no mocks, no private access) and to check 5 (no literal to interrogate). Severity **high** when it is the behaviour's only test, otherwise **medium**. Fix: an independently-sourced expected value (a known-good literal, a worked example from the spec, a fixture row). The scan stays silent when the expected value comes from a fixture row, from a deliberately _different_ algorithm used as an oracle (a slow reference implementation checking a fast one, a round trip through an inverse function), or from a restatement of the requirement — the check turns on "computed the way the code computes it", not on "computed".                                                                                                                                 |
| 12 | **Parallel-unsafe unit tests**                                  | A unit test that mutates process-wide state — an environment variable, the working directory, a module-level singleton — instead of taking it as a parameter or an injected seam. Parallel workers share one process, so the suite has to run serially and every other test pays for it. A **static, source-shape** check: it fires on the mutating call read in the source, never on an observed race. Silent for files already on the repository's parallel-unsafe manifest (known debt — the check exists to stop that list growing), for declared integration tests, and for state the test itself owns. Severity **medium**. Fix: the seam — never a `--no-parallel` switch and never a new known-debt entry. Reported as one finding listing the affected files, never one per file.                                                                                                                                                                                                                                                                                                                                                                           |
| 13 | **Slow unit tests**                                             | A unit test whose _shape_ shows it cannot meet the unit budget `CODING-STANDARDS.md` sets: a wall-clock sleep, a retry loop with real backoff, a polling wait, or a spawned repository script or binary. A **static, source-shape** check — the audit does not execute tests, so it never reports a measured or estimated duration and never writes a number of seconds it did not read in the source. Silent for files the repository declares as script-driving suites — on the integration-test manifest, or named as a suite the every-change gate runs deliberately with a reason recorded (VibeCoder's `IN_GATE_SCRIPT_SUITES`, Issue #1598) — for waits against an injected clock the test advances, and for ratio assertions that time the same work at two input sizes (those are check 3's call — reported unless the repository's own testing standard explicitly allows ratio tests — so a ratio test is never filed under both). Severity **medium**, **high** when one test's waits dominate the suite. Fix: a seam that removes the wait, or reclassification into the integration-test manifest. Reported as one finding listing the affected files. |

### Exemption — production regression tests are sacred (from v7 onward)

A test that reproduces a real production bug — named for the incident, or
carrying a comment identifying it (an issue reference, a date, a short
description of the failure) — is **never** a check 9 or check 10 finding, and is
exempt from any "what bug does this catch?" reasoning. The incident is its
justification.

Such a test often _looks_ redundant (a near-duplicate of the case beside it) or
_looks_ like it only exercises framework behaviour — precisely because the
production failure lived in that seemingly-trivial gap. Without the exemption,
checks 9 and 10 would recommend deleting exactly the tests that must never be
deleted. Phase 3 triage drops these candidates silently.

The exemption scopes to checks 9 and 10 only: a sacred regression test that also
mocks a state object (check 8) or greps source text (check 2) is still reported
under those checks.

### Coverage-gap pre-pass (check 7)

When a wrapper supplies request text, the agent interprets that scope before any
coverage-gap discovery. The whole-repository deterministic pre-pass is skipped
for these requests, including broad wrapper requests; the agent still performs
their authorised audit. This avoids discovering unrelated gaps before a narrow
natural-language scope can take effect.

When invoked without a request body, the `test-audit` template runs a
deterministic, Deno-native pre-pass
([`coverage_gap_scanner.ts`](../worker/deno/lib/coverage_gap_scanner.ts)) before
invoking Claude:

1. **Enumerate** exported functions with `deno doc --json` over the cloned repo
   (a static documentation extractor — it does **not** execute repo code, and it
   is never an npm-based extractor, per).
2. **Cross-check** each symbol against the concatenated test sources with a
   whole-word grep; functions with no referencing test are gaps.
3. **Inject** the rendered `file:line — symbol` list into the prompt's
   `{{COVERAGE_GAPS}}` input as a verified starting point.

The pre-pass is **best-effort**: any failure (non-Deno repo, `deno doc` error)
renders the `(none)` sentinel, and Claude still self-drives check 7 on its
language-agnostic path — enumerating `pub fn` (Rust), `public … (` (Java),
capitalised `func` (Go), module-level `def` (Python), and exported shell
functions by static grep.

## Idle trigger

```mermaid
sequenceDiagram
    autonumber
    participant Main as run_core (main loop)
    participant Filer as maybe-file-idle-task
    participant Template as test-audit template
    participant Claude
    participant GH as GitHub

    Main->>Filer: idle pass — nothing claimable
    Filer->>Filer: per-repo wrapper census<br/>(which repos already hold one?)
    Filer->>Filer: 1/20 RNG picks test-audit<br/>(only when the config enables it — opt-in)
    Filer->>Template: buildIssueBody(repo)
    Template->>Template: load prompts/test_audit/<br/>(substitute placeholders)
    Template->>GH: gh issue create — title `Run a test-audit scan`,<br/>label `idle-task`, no milestone
    GH-->>Filer: new human-style wrapper issue
    Main->>Main: next iteration claims the idle-task issue
    Main->>Template: idle_task_claim_handler.runTask(repo)
    Template->>GH: ensure `test-audit` label exists
    Template->>GH: list open `test-audit` issues (BEFORE snapshot + known-open ids)
    Template->>Claude: invoke with prompt<br/>(known-open ids = skip-list)
    Claude->>GH: gh issue create — one per surviving finding (cap 6)
    Claude-->>Template: clean exit (no JSON, no summary)
    Template->>GH: list open `test-audit` issues (AFTER snapshot)
    Template->>Template: diff AFTER − BEFORE = newly-filed issue numbers
    Template-->>Main: close wrapper with "no findings" or<br/>"Test-audit scan complete. Filed N issues: …" or<br/>"Newly-filed count unavailable …" (a snapshot lookup failed)
```

The flowchart below summarises the same flow as a decision tree.

```mermaid
flowchart TD
    classDef gate fill:#fef3c7,stroke:#b45309,color:#1f2937;
    classDef phase fill:#dbeafe,stroke:#1d4ed8,color:#1f2937;
    classDef output fill:#dcfce7,stroke:#15803d,color:#1f2937;

    Idle[Idle trigger<br/>run_core: nothing claimable]
    Idle --> Pick{1/20 RNG over the<br/>enabled idle-task templates}
    Pick -- test-audit --> FileWrapper[File wrapper issue<br/>title: 'Run a test-audit scan'<br/>label: idle-task<br/>no milestone — skipMilestone: true]:::output
    FileWrapper --> Claim[Next iteration<br/>claims the idle-task issue]
    Claim --> Ensure[Ensure `test-audit` label exists]:::phase
    Ensure --> Before[Snapshot 1 — list open<br/>`test-audit` issues BEFORE<br/>+ build known-open id list]:::phase
    Before --> Run[Invoke Claude<br/>read-only static review<br/>thirteen audit checks]:::phase
    Run --> Cap[Triage — drop unbacked,<br/>dedup, suppress, cap at 6<br/>high > medium > low]:::phase
    Cap --> FileFindings[Phase 4 — gh issue create<br/>labels: test-audit, severity:&lt;level&gt;]:::phase
    FileFindings --> After[Snapshot 2 — list open<br/>`test-audit` issues AFTER]:::phase
    After --> Diff[Template diff:<br/>AFTER − BEFORE = newly filed]:::output
    Diff --> Close[Close wrapper with summary<br/>'no findings' OR<br/>'Test-audit scan complete. Filed N issues: …' OR<br/>'Newly-filed count unavailable …'<br/>never raises a PR]:::output
    class Pick gate;
```

## Wrapper issue layout

The wrapper issue is **human-style** — no hidden marker, no parameters block.
Anyone can paste the same prompt into a fresh issue with the `idle-task` label
and the worker will run it identically.

- **Title:** the literal string `Run a test-audit scan`. Dispatch matches the
  title to
  [`testAuditTemplate.buildIssueTitle(repo)`](../worker/deno/lib/idle_task_templates/test_audit_template.ts).
- **Body:** the latest `prompts/test_audit/` template with the three
  placeholders substituted at file time — `{{SUPPRESSED_IDS}}`,
  `{{KNOWN_OPEN_FINDING_IDS}}` and `{{OPEN_ISSUE_TITLES}}` (all render as
  `(none)` on the wrapper itself; both dedup lists are rebuilt from live issues
  at claim time, **repo-wide and label-blind** — see
  [Cross-label dedup](IDLE-TASK-FRAMEWORK.md#cross-label-dedup--the-open-issue-title-list)
  for the bounds, the loud `TRUNCATED` log, and the silent-skip rule).
- **Body fingerprint:** the prompt's H1 begins `# Test-Audit …`, matched by
  `TEST_AUDIT_BODY_FINGERPRINT` so dispatch recognises the wrapper even if the
  title was edited (body-fingerprint dispatch).
- **Label:** the canonical `idle-task` label. No workflow labels.
- **No milestone** — the template sets `skipMilestone: true`, so the wrapper
  never gates a milestone-merge PR.

## Cadence — once per week per repo (when enabled)

The template sets `cooldownHours: 168`, so, when the template is enabled, a
given repo is scanned for test quality **at most once per week**. The per-repo
cooldown gate (`worker/deno/lib/idle_task_cooldown_gate.ts`) keys the window off
the `createdAt` of the most recent wrapper or finding the template produced in
that repo, so a fast-failing scan still counts towards the window. A heavy
weekly sweep deliberately runs less often than the framework default (24h).

## Issue label scheme

Filed test-audit issues carry exactly two labels — no operational/workflow label
is ever added.

| Label              | Allowed values                                     | Meaning                                                                                                                                                   |
| ------------------ | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test-audit`       | (constant)                                         | Always present; used by the before/after snapshot query. The finding-id dedup and known-open look-ups are repo-wide (Issue #539) and do not filter on it. |
| `severity:<level>` | `severity:high`, `severity:medium`, `severity:low` | Exactly one per issue.                                                                                                                                    |

Unlike the best-practices scan there is **no `lang:<bucket>` label** — the scan
is language-agnostic, so a single `test-audit` label scopes all findings.

Operational labels (`planning`, `work-on`, `top-priority`, `low-priority`,
`failed`, `failed-once`, `needs-human`, `best-model`, `question`,
`refine-issue`) are **never** applied by the scanner. The canonical
pickup-priority order is `top-priority` > `work-on` > `low-priority` >
`idle-task`; `idle-task` is the only label the Vibe Coder may self-apply.
[`label_security.ts`](../worker/deno/lib/label_security.ts) strips any
operational label added by the worker on the next scan, so an accidental
operational label cannot persist.

### Severity guidance

- **`severity:high`** — the test actively prevents safe refactoring (an
  implementation-coupled assertion gating a whole module; an unjustified
  expected value asserted across many files; an unreviewable golden file
  regenerated on every change), or a critical-path public function appears to
  lack any behavioural coverage.
- **`severity:medium`** — the test is wrong but isolated (a single flaky timing
  assertion; one grep-as-assertion).
- **`severity:low`** — the test is suspect but the harm is limited (a small
  unjustified expected value, in a rarely-modified function).

## Stable finding ID recipe

Each finding's stable id is `BP-<12 hex>` computed from the inputs:

```
{ repo, "test-audit", audit-check slug, affected symbol or file }
```

The literal `"test-audit"` discriminator is **required** so test-audit ids never
collide with best-practices findings for the same file — both families share the
`BP-` id space, but the discriminator keeps them disjoint. The
`audit-check slug` is a stable identifier for which of the eleven checks fired
(e.g. `implementation-coupled-assertion`, `potentially-untested-public-api`,
`tautological-expected-value` — check 11 takes its own slug rather than sharing
check 5's `unjustified-expected-value`); the id derives from the audit check
plus the affected symbol / file, **not** from the display title, so future
finding-title wording changes never churn the id. Whitespace and identifier
renames are normalised to equivalence so the same root cause yields the same id
across runs, which is what makes dedup and in-source suppression stable.

> **v5 one-time transition.** v5 revised finding-title wording and moved the id
> off the title onto the audit-check slug. A previously suppressed or known-open
> finding may therefore re-file **once** as repos transition from v4 — a
> deliberate, one-time change, after which title wording can evolve without
> churning ids.

## 6-finding cap and priority order

A single test-audit run files **at most 6 standalone findings**. The cap is
enforced in Phase 3 of the prompt: Claude sorts surviving findings by severity
(high → medium → low) and keeps the top 6.

**No overflow tracker.** Like the best-practices scan — and unlike the
security-scan template — the test-audit scan does **not** file an overflow
tracker when more than six candidates survive triage. Surplus candidates are
silently dropped from this run; the next weekly scan (when enabled) re-detects
them (subject to dedup against open issues).

## Suppression-comment syntax

A finding can be suppressed in-source by adding the host language's standard
ignore comment with the finding ID and a short reason. The test-audit scan
shares the `best-practice-ignore: BP-…` grammar with the best-practices scan —
recognised by
[`worker/deno/lib/suppression_comments.ts`](../worker/deno/lib/suppression_comments.ts)
— and applies on every subsequent run (the suppressed id is pre-substituted into
the `{{SUPPRESSED_IDS}}` placeholder so Claude drops the finding in Phase 3
triage).

The canonical form is `best-practice-ignore: BP-<id> — <reason>`. Worked
examples per language family:

```typescript
// best-practice-ignore: BP-1234567890ab — this call-order assertion is
// load-bearing: the protocol genuinely requires step A before step B.
expect(mock).toHaveBeenNthCalledWith(1, "handshake");
```

```rust
// best-practice-ignore: BP-1234567890ab — the magic value is the value
// the RFC fixes; see the citation in the doc comment above.
assert_eq!(checksum(&packet), 0xCAFEBABE);
```

```python
# best-practice-ignore: BP-1234567890ab — the timing assertion guards a
# hard real-time deadline that is part of this module's contract.
assert elapsed_ms < 5
```

The grammar also accepts `# noqa: BP-…` (Python) and
`// eslint-disable-next-line BP-…` (TypeScript/JavaScript) for convenience, so
an existing ignore comment can carry the BP-id without adding a second marker.

## No PR, ever

A test-audit idle-task **never raises a pull request**, regardless of outcome.
Every finding is filed as a standalone GitHub issue in the scanned repo; the
wrapper idle-task issue is closed with a summary comment and nothing else.
Because the template sets `skipMilestone: true`, the wrapper is not assigned to
any milestone, so closing it never triggers the milestone-completion → merge-PR
flow that ordinary milestone work uses.

The only artefacts a test-audit run produces are:

1. **New finding issues** filed by Claude itself via `gh issue create` from
   Phase 4 of the prompt, capped at six per run.
2. **A closing comment** on the wrapper idle-task issue — either `no findings`
   or `Test-audit scan complete. Filed N issues: #A, #B, …` (numbers sorted
   ascending so the comment is deterministic). A failed before/after snapshot
   lookup renders the unknown-count string instead (Issue #1105) — see
   [IDLE-TASK-FRAMEWORK.md → The newly-filed diff](IDLE-TASK-FRAMEWORK.md#the-newly-filed-diff--unknown-is-not-empty).

Auto-remediation is **out of scope** for the scan. Fixes are filed as ordinary
issues that flow through the normal triage → planning → work-on pipeline, where
each fix (rewrite or delete) is implemented and reviewed individually.

## Related documentation

- [`docs/IDLE-TASK-FRAMEWORK.md`](IDLE-TASK-FRAMEWORK.md) — Framework operator
  manual; lifecycle diagram common to every template.
- [`docs/BEST-PRACTICES-SCAN.md`](BEST-PRACTICES-SCAN.md) — Sibling template
  (best-practices review). This document mirrors its structure.
- [`docs/SECURITY-SCAN.md`](SECURITY-SCAN.md) — The first idle-task template
  (security audit).
- [`prompts/test_audit/`](../prompts/test_audit/) — Orchestrating prompt (Phases
  1–4). The cap, label set, thirteen audit checks, and per-finding body shape
  live in the prompt, not in Deno code.
- [`DESIGN-PRINCIPLES.md`](../DESIGN-PRINCIPLES.md#test-audit-scans-template-3)
  — Worker-side design principles for the test-audit scan.
