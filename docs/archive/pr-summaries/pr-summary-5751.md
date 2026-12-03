## Summary

Minimum release age is now stated everywhere as a version-selection rule. The
CI-fix prompt no longer adopts a release inside the window to clear an advisory
(the `--minimum-dependency-age=0` path from #1847/#4471 is gone). It takes the
newest release outside the repository's configured window. When every fixed
release is still too young, it makes no change and replies with the earliest
eligibility. The guidelines, reviewer brief, best-practices audit,
`SECURITY.md`, the triage runbook, `CODING-STANDARDS.md` and the workflow docs
agree. The generated `deno-outdated` workflow no longer shortens a longer
configured age to one day. The deterministic age-only classifier, per-dependency
incident/recheck state and end-to-end native resolution are not built yet.

Part of #5751.

## Spec

### Intent and Rationale

- The owner directive (3 December 2026) treats an immature release as
  ineligible, not as something to wait for or bypass. The CI-fix prompt
  instructed the opposite for audits, so the prompt and every restatement of it
  had to change together.
- "Use configured age, not hard-coded universal 24h": the deno-outdated
  template's unconditional `--minimum-dependency-age=P1D` overrode a longer
  `deno.json` age, so the flag is now passed only where no age is configured.

### Essential Design Decisions

- In-window advisory case: the CI-fix run makes no dependency change and does
  not remove, replace or vendor the dependency only because its fix is too
  young. Removing or vendoring is the paid repair churn the issue forbids, and
  the owner comment says to track and recheck a CVE rather than block on it.
- Emergency adoption of an external in-window release needs a maintainer's
  explicit approval of the exact package and version (`SECURITY.md`, "Emergency
  dependency override"). Risk triage weighs exposure, active exploitation,
  severity, mitigations and whether an aged patch exists. No numerical deadline
  is set.
- The workflow detects a configured age with
  `grep -qs '"minimumDependencyAge"' deno.json deno.jsonc`. It does not parse
  JSONC, so a commented-out key counts as configured. That is accepted because
  the canonical config always carries the key.
- The worker still charges a CI-fix attempt for each in-window no-change reply.
  The prompt says so ("not yet: #5751 will suspend these retries"). The
  suspension mechanics are the missing part of criterion 3.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@015d6a37e8e0 — since
  2026-12-02T23:51:20Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The trusted owner comment on the issue keeps the authorised emergency
  exception and rules out any automatic exemption or numerical SLA.
- The Fable-tier reviewer sub-agents failed with HTTP 429 ("You've reached your
  Fable limit"); both reviews were re-run on Opus.

## Evidence

Prompt, documentation and workflow-template change; no UI file is touched.

```mermaid
flowchart TD
    A["Red dependency audit (CI-fix)"] --> B{"A fixing release outside<br/>the configured window?"}
    B -->|yes| C["Bump to the newest eligible release;<br/>every moved lockfile version eligible too"]
    B -->|no| D["No dependency change;<br/>reply: advisory, oldest fix, publish time,<br/>configured age, earliest eligibility"]
    D --> E["Emergency adoption only with a maintainer's<br/>approval of the exact package and version"]
    F["deno-outdated workflow"] --> G{"deno.json / deno.jsonc sets<br/>minimumDependencyAge?"}
    G -->|yes| H["deno outdated --update --latest"]
    G -->|no| I["... --minimum-dependency-age=P1D"]
```

Issue numbers cited as provenance:

- #5751: Enforce dependency minimum age at selection, not by stalling unrelated
  PRs
- #5717: Implement fix-aware dependency audit and deduplicated CVE issue
  lifecycle across the fleet (named here only, not in the diff)

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Canonical security rule, coding standards, injected guidelines,
  CI-fix and reviewer prompts agree; no automatic quarantine bypass or routine
  waiting for newest release. Use configured age, not hard-coded universal 24h.
  — evidence:
  `worker/deno/tests/ci_fix_prompt_v4_test.ts::ci_fix - minimum release age is a selection rule with no automatic bypass (Issue #5751)`,
  `worker/deno/tests/dependency_age_selection_5751_test.ts`,
  `worker/deno/tests/workflow_definitions_test.ts::workflow_definitions - deno-outdated template lets a configured minimumDependencyAge win over the canonical floor (Issue #5751)`
  — reviewer: partial — reason: the reviewer's only gap was the hard-coded `P1D`
  in `worker/deno/lib/workflow_definitions.ts`. It was fixed after that review
  (74f18c2e1), and the Standards findings on restatements were fixed too.
- **missing** — Native resolution selects eligible direct and transitive
  versions across Rust, Deno/npm, Actions and other managed ecosystems; retain
  eligible lock graph or roll back optional bumps if necessary. Never downgrade
  into a prohibited advisory or use an unverified/yanked release as a supposed
  fix. Use age-aware repo scripts and deterministic checks; avoid duplicated
  resolver logic. — reviewer: missing — reason: only the CI-fix prompt states
  the selection; `bump_deps.ts` still reverts an in-window bump rather than
  selecting an older eligible version, and no resolver path is verified end to
  end.
- **missing** — Deterministically classify known age-only failures separately
  from unknown registry failure, scanner failures, and real test failures;
  downstream skipped-setup noise must not drive repairs. Reuse one verified
  incident/recheck state per affected dependency/constraint; no repeated model
  calls, PR churn, generic needs-human escalation, or CI reruns while no
  eligible version can change the outcome. Recheck after earliest eligibility or
  material registry/base change. Pure optional bump PRs can be
  withdrawn/recreated later; preserve substantive work. — reviewer: missing —
  reason: `classifyCiFailure` has no age-only category and there is no
  incident/recheck state; each in-window no-change reply is still charged as a
  CI-fix attempt, so the futile-retry loop remains.
- **partial** — Best-practices/workflow audit finds violations fleet-wide and
  files deduplicated issues; normal reviewed rollout, no direct protected-branch
  edits. Test too-young latest with aged predecessor, transitive/parent
  downgrade, no suitable version/yanked graph, older eligible fix, unknown age,
  different configured ages, threshold crossing, and no repeated paid repair.
  Preserve all quality and security gates. — evidence:
  `worker/deno/tests/dependency_age_selection_5751_test.ts::Issue #5751 - general bucket flags automation adopting an in-window release`
  — reviewer: partial — reason: the audit bucket now flags in-window automation
  and the workflow template change rolls out through the normal sync, but the
  listed scenario tests need the resolver and retry mechanics, which are not
  built.
- **met** — This issue owns age-selection and retry mechanics; #5717 owns
  advisory qualification and CVE issue lifecycle. — evidence: no file in the
  diff touches advisory qualification or the CVE issue lifecycle — reviewer: met
- **unrequested** — the CI-fix prompt adds "Do not remove, replace or vendor the
  dependency itself only because its fixed release is too young" — reviewer:
  unrequested — reason: it covers the advisory case only (the yanked-pin path is
  untouched). Removing or vendoring to dodge the window is the repeated paid
  repair the issue and owner comment forbid.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — An edited test lost the absence check for the old
  unconditional bypass sentence — evidence:
  `worker/deno/tests/ci_fix_prompt_v4_test.ts:199` — reason: fixed in this diff
  (the sentence is back in `REMOVED_BYPASS`)
- **violation** — Every restatement of a rule gives the same answer: the
  in-window exception was missing from other restatements — evidence:
  `CODING-STANDARDS.md:2170`, `docs/PROMPTS.md:35`,
  `docs/workflows/ci-fix.md:464` — reason: fixed in this diff (the exception was
  added there and in the guideline twin)
- **violation** — Absolute claim contradicted by the workflow template —
  evidence: `DESIGN-PRINCIPLES.md:2701` — reason: fixed in this diff (the
  template now matches the claim, and the sentence describes it)
- **violation** — Replacing a rule deletes the old one: the hard-coded `P1D`
  floor stayed in the generated workflow — evidence:
  `worker/deno/lib/workflow_definitions.ts:632` — reason: fixed in this diff
- **violation** — Absolute claims not backed by code (bump-deps selecting older
  versions; never holding a PR) — evidence: `SECURITY.md:198` — reason: fixed in
  this diff (the paragraph now describes the revert path as it is)
- **violation** — A drift pin retyped `24h` instead of reading the constant —
  evidence: `worker/deno/tests/dependency_age_selection_5751_test.ts:33` —
  reason: fixed in this diff (built from
  `CANONICAL_MINIMUM_DEPENDENCY_AGE_HOURS`, also in the CI-fix test)
- **clean** — check where you insert (lead-ins and following lists intact after
  the `SECURITY.md` paragraph was moved under its heading), dummy and "how"
  tests, documentation-drift section scoping in the new test file, named tests
  exist, no workflow file under `.github/workflows/` changed, Australian
  English, emergency-override wording agrees across `SECURITY.md`, the triage
  runbook, the reviewer brief, the best-practices bucket, the guidelines and the
  audit-failure issue body, no hidden files staged.

## Test Plan

- `worker/deno/tests/ci_fix_prompt_v4_test.ts`: four tests that pinned the
  removed bypass were rewritten. They now assert the new selection rule
  (configured window sources, never shortened to the canonical hours, yanked
  releases refused, parent/whole-graph check), the in-window "make no dependency
  change" reply, and that it "is not a `Depends on` deferral". They also assert
  that `--minimum-dependency-age=0`, `regardless of its publish
  age`,
  `Apply the zero age`, `keeps the 24h floor` and the old unconditional sentence
  are absent.
  - Obsolete by the issue ("`prompts/ci_fix/prompt.md` currently explicitly
    instructs automatic age bypass ... contrary to owner direction"): the zero
    age assertions and the "take the oldest release that satisfies the
    requirement" pin for packages published together; that case is now the
    in-window case.
  - Still pinned: the audits covered, the any-depth `'*Cargo.lock' '*deno.lock'`
    diff and its negative root-only check,
    `cargo update -p <crate> --precise
    <version>`, the config/`exclude` edit
    ban, and no unsubstituted placeholder.
  - The new assertions failed against the base prompt before the edit.
- `worker/deno/tests/dependency_age_selection_5751_test.ts` (new): guidelines
  selection rule, conditional Deno flag, reviewer-brief blocking finding and the
  best-practices bucket rule; all four failed before the prompt edits.
- `worker/deno/tests/workflow_definitions_test.ts`: new test parses the
  deno-outdated template, checks `set -euo pipefail`, the unflagged configured
  branch and the `P1D` fallback, and runs the template's real `grep -qs`
  condition in temporary directories. The probe exits 0 for a `deno.json` with
  the key, non-zero for one without it, and 0 for a `deno.jsonc` holding it. The
  test failed before the template change. The existing #2540 assertion is
  unchanged.
- `worker/deno/tests/audit_failure_notifier_test.ts`: the existing "names the
  ecosystem" test gains assertions that the body uses `deno update` with the
  configured age and the maintainer-approval wording, and no longer contains
  `--minimum-dependency-age=24h`. It failed before the notifier change, and no
  existing assertion was removed.
- `./quality.sh < /dev/null` on 74f18c2e1:
  `Result: PASSED (with skipped
  checks)` — config integration and checkov
  skipped; deno tests, lint, type check, fmt, markdownlint, mermaid and semgrep
  passed.
