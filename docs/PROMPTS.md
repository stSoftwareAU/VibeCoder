# 📝 Prompt goals (summary)

The Vibe Coder uses versioned markdown templates in the `prompts/` directory to
instruct Claude. The full text of each prompt is long and not published here;
this page summarises **the goal of each prompt type** so you know what the
worker is being asked to do in each workflow. For versioning rules and how to
extend prompts, see
[Extending the Worker](EXTENDING.md#-prompt-templates). For the
rubric used to audit a prompt against Anthropic's prompting best-practices
guide, see
[Prompt best-practices checklist](PROMPT-BEST-PRACTICES-CHECKLIST.md). For the
house form of every term and shared section heading the templates share, see
[Prompt house vocabulary](PROMPT-HOUSE-VOCABULARY.md). For
coding standards (TDD — Test-Driven Development, real tests, quality gates) that
are embedded in these prompts, see [AGENTS.md](../AGENTS.md).

---

## Prompt types and goals

The rows below are the templates **this repository ships**. An operator can
add a row — a new GitHub label mapped to a prompt file on their own host — or
replace the template behind an existing one, without publishing either: see
[Custom Label Prompts](CUSTOM-PROMPTS.md).

| Prompt                     | Goal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **coding_guidelines**      | Shared principles and rules embedded into other prompts: KISS (Keep It Simple, Stupid), DRY (Don't Repeat Yourself), Australian English, secure coding principles, and how to use available tools (e.g. `gh`, Playwright). Not used alone; every phase loads its core layer, and only code-writing phases load the code layer (Issue #2574, see [EXTENDING.md § Phase-scoped coding-guidelines layers](EXTENDING.md#phase-scoped-coding-guidelines-layers)).                                                                                                                                                                                                              |
| **coding_guidelines_&lt;provider&gt;[_&lt;model&gt;]** | Optional per-model overlay appended behind the agnostic `coding_guidelines` baseline when the worker knows which agent is running the prompt (Issue #374). Holds working-style guidance that is only true of that provider or model; absent for an identity, the baseline is used unchanged. See [EXTENDING.md § Per-model coding-guidelines overlays](EXTENDING.md#per-model-coding-guidelines-overlays). |
| **issue**                  | Implement a GitHub issue: read AGENTS.md/README, follow TDD (failing tests first, real “what” tests), handle untrusted issue content safely, run quality checks, commit with clear messages, and produce a PR summary with evidence. The summary carries a `## Spec` section right after `## Summary` — `### Intent and Rationale`, `### Essential Design Decisions` and `### Undiscoverable Facts`, at most four bullets each — recording what a reviewer cannot recover from the diff (`prompts/issue/prompt.md`, Issue #2913). Run autonomously (no plan mode); take concrete actions, don’t just suggest. When the issue turns out to be already fixed, declare it with the `vibe-already-resolved` marker and cite the commit/PR and how it was verified, so the worker closes the issue with that evidence instead of escalating it. When the issue body carries a `## Acceptance Criteria` section, the summary must close each criterion out as `met` / `partial` / `missing` with the file or test that evidences it, a one-line reason for every gap, and an `unrequested` entry for any change in the diff not traceable to the issue (`prompts/issue/prompt.md`, Issue #518) — see [Issue processing § Acceptance-criteria closure](workflows/issue-processing.md#-acceptance-criteria-closure-before-the-pr). When the issue carries the `bug` label, the summary must also carry a `## Reproduction` block naming the symptom, the reproduction status as `verified` / `partial` / `not-run`, and the covering regression test — `verified` only when the test was observed failing against the unfixed code and passing after the fix (`prompts/issue/prompt.md`, Issue #521), with the method behind that status — a red-capable command first, minimised into the regression test — stated in the same template (Issue #661) — see [Issue processing § Reproduction status](workflows/issue-processing.md#-reproduction-status-on-a-bug-fix). A criteria-bearing issue also dispatches two independent reviewer sub-agents before the summary is written — a Spec reviewer given only the diff and the issue body, whose verdict populates the closure block, and a Standards reviewer given the diff and `CODING-STANDARDS.md`, whose findings sit under their own `## Standards Review` heading, never merged or reranked across axes (`prompts/issue/prompt.md`, Issue #663); every `violation` there carries `reason: fixed in this diff`, or `reason: pre-existing, filed #<n>` for a breach on a line the diff did not touch, and the gate refuses any other reason (`independent_review_gate.ts`, Issue #3196) — see [Issue processing § Independent review on two axes](workflows/issue-processing.md#-independent-review-on-two-axes). Any file the run adds or changes under `.github/workflows/` is held to the file-scoped Actions checks: the prompt names every `WORKFLOW_FILE_CHECKS` rule, commits a workflow-sync template's YAML verbatim with its already-resolved pins copied as given, and forbids writing an action SHA from memory (`prompts/issue/prompt.md`, Issue #1825). A code change still owes a documentation update. The docs-sweep line, the removed-assertion table, the branch-outcomes facts file and the claim check were removed (Issue #4234). A rule the target repository's standards say only review enforces is always a Standards `violation` when the diff breaches it, the `clean` line names each such rule checked, and step 1 has the agent merge new names into a module's existing imports rather than start a second import block (`prompts/issue/prompt.md`, Issue #3230). |
| **planning**               | Break down an issue into actionable sub-issues — no code, no branches, no PRs. Create sub-tasks as GitHub issues via `gh`, apply no reserved workflow labels, and post a summary comment. Used when the issue has the `planning` label.                                                                                                                                                                                                                                                                                                                                            |
| **question**               | Answer a question on a GitHub issue: read the issue and comments, then produce a helpful, accurate answer that is posted as a comment. No code changes, no branches, no PRs. Used when the issue has the `question` label.                                                                                                                                                                                                                                                                                                                                                         |
| **pr_feedback**            | Address PR review feedback: read the comment and code, then either make the requested code changes (following TDD and project conventions) or explain why no change is needed. Resolve conflicts (e.g. scope vs. reviewer suggestion) per project rules. Used when the worker picks up PR comments (e.g. thumbs-up or authorised commenter).                                                                                                                                                                                                                                        A fix still updates the manuals and doc comments the change makes false (Issue #4234). A fix calls or imports existing code rather than copying it, and a finding that flags a copy is fixed by replacing the copy with a call or import, while a test keeps an independent expected value (`prompts/pr_feedback/prompt.md`, Issues #3084 and #4688). |
| **spelling_fix**           | Fix spelling check failures on a PR: correct genuine typos and add valid terms (technical terms, acronyms, proper nouns) to the project spelling config. Use Australian English. No other code changes. Used when a PR fails a spelling check.                                                                                                                                                                                                                                                                                                                                     |
| **ci_fix** | Fix CI failures on a PR: diagnose the failing check using the failure classifier, apply a minimal fix that addresses the root cause, and do not disable or skip tests. Diagnosis is gated behind a reproduction loop — a red-capable command before any hypothesis, minimised before the fix, three to five ranked falsifiable hypotheses before instrumenting, and `[DEBUG-…]`-tagged instrumentation grepped out before the commit — with a bounded attempt and an honest give-up path (Issue #661); see [CI fix § The reproduction loop](workflows/ci-fix.md#-the-reproduction-loop-before-the-fix). When the same check is failing on the **base branch**, the agent says so and ends its `.pr_response_message` with a `Depends on owner/repo#N` line naming the tracking issue (searching that repo first and filing one only when none exists); the worker verifies the base branch's latest run of that check is red with the same failure as the pull request's log (or the tree-equivalent merged-PR run of the same workflow) and then defers — one comment, no `needs-human`, no attempt charged (Issue #1880); see [CI fix § Decision points and exceptions](workflows/ci-fix.md#-decision-points-and-exceptions). A dependency audit is the exception the CI-fix prompt instructs the agent to make: when a suitable fix exists (a patched release the repository's configured minimum dependency age admits; [CODING-STANDARDS.md](../CODING-STANDARDS.md#release-gating-and-upstream-cves-organisation-wide)) it is fixed in the PR even when the base is red, never deferred, and the dependency replaced or vendored, never handed to a human, only when no edge can be upgraded, removed or replaced and a suitable replacement exists ([Dependency audit failures](../prompts/ci_fix/prompt.md#dependency-audit-failures)). With no suitable fix, including a patched release too young for the repository's configured minimum dependency age, the agent makes no bump and records the advisory on its one tracking issue. Since stSoftwareAU/VibeCoder#3141 landed, the worker enforces the no-deferral rule: it refuses a `Depends on` deferral for a dependency-audit check and runs the ordinary charged path. The repair PR for a red default branch (`fix/red-default-branch-*`) is never deferred either; its prompt says so and the worker refuses the deferral (Issue #5437). Used when a PR fails CI. |
| **grill-me**               | Refine an under-specified issue by asking the user a small number of multiple-choice questions, one round at a time. Posts task-list checkbox question choices and updates the issue title/body each round; hands control back to a human via `needs-human` after Round N. Used when the issue has the `grill-me` label — see [grill-me workflow](workflows/grill-me.md).                                                                                                                                                                                                          |
| **workflow_setup** | Provision the standard CI/security GitHub Actions workflows in a target repository (lint, test, Dependency Review, Gitleaks secrets scan, Semgrep SAST, private-repo-14 scorer hardening, markdown-lint). SHA-pins every action and writes each generated workflow on a branch behind a PR. Built by the `build-workflow-setup-prompt` CLI operation; it has no automated caller today — `setup workflow-sync` audits workflows natively and loads no prompt. |
| **planning_critique** | Second turn of a two-stage planning run: adversarially attack the draft plan produced in the first turn, revise it once, then publish the final sub-issues. The critique itself is never published. Used immediately after the planning draft turn. |
| **security_scan**          | Run a MythOS-style four-phase security audit (Plan → Per-chunk detection → Triage → JSON+Markdown report) over a monitored repository. Output drives `security_scanner.ts`, which files findings as `security`-labelled issues. Idle-task template #1 — see [Security Scans — Operator Manual](SECURITY-SCAN.md) and `prompts/security_scan/`.                                                                                                                                                                                                                                     |
| **best_practices**         | Run a bucket-scoped best-practices review (one of rust, typescript, react, java, html, aws-cloudformation, terraform, general, design) over a monitored repository, filing findings as `best-practices`-labelled issues. Idle-task template #2 — see [Best-Practices Scans](BEST-PRACTICES-SCAN.md) and `prompts/best_practices/`.                                                                                                                                                                                                                                                         |
| **test_audit**             | Run a language-agnostic static test-suite maintainability and coverage-gap audit, flagging implementation-coupled tests (HOW) that assert on incidental implementation details rather than observable behaviour (WHAT) — an informal project heuristic. Files findings as `test-audit`-labelled issues. Idle-task template #3 — see [Test-Audit Scans](TEST-AUDIT-SCAN.md) and `prompts/test_audit/`. Opt-in: runs only when requested or configured (Issue #5096).                                                                                                                                                                              |
| **github_actions_audit**   | Run a weekly workflow-only GitHub Actions audit (SHA-pinning, supply-chain hardening, stale action majors, EOL runtimes, deprecated/obsolete steps) over a monitored repository. Files findings as `github-actions-audit`-labelled issues. Idle-task template #4 — see [GitHub Actions Audit Scans](GITHUB-ACTIONS-AUDIT-SCAN.md) and `prompts/github_actions_audit/`.                                                                                                                                                                                                             |
| **supply_chain_readiness** | Run a weekly static, evidence-backed audit of the repo's posture for surviving and responding to a supply-chain compromise (lockfiles, SBOM, CI vuln-scan, quarantine override, runbook). Files findings as `supply-chain-readiness`-labelled issues. Idle-task template #5 — see [Supply-Chain Readiness Scans](SUPPLY-CHAIN-READINESS-SCAN.md) and `prompts/supply_chain_readiness/`.                                                                                                                                                                                            |
| **orphan_deps**            | Run a weekly metadata-backed audit of the repo's declared / locked dependency set for orphaned, abandoned, deprecated, or end-of-life dependencies, suggesting a maintained replacement for each. The one sanctioned-network exception (registry / source-host metadata within a strict allow-list — no installs, no lifecycle scripts). Files findings as `orphan-deps`-labelled issues. Idle-task template #6 — see [Orphan-Dependency Scans](ORPHAN-DEPS-SCAN.md) and `prompts/orphan_deps/`.                                                                                   |
| **quorum**                 | Draft the implementation plan for one issue — approach, the work to be done, risks and trade-offs, assumptions — as reply text only. No sub-issues (the `planning` phase splits the issue up afterwards), no code, no branches, no PRs. Both Quorum planners receive this prompt, and neither is told a second plan is being drafted, so the two drafts are independent by construction. See `prompts/quorum/`.                                                                                                                                                                    |
| **quorum_judge**           | Choose between two candidate plans for the same issue, identified only as **Plan A** and **Plan B** with no vendor identity, and return a machine-parseable `<quorum_verdict>` JSON block carrying the winner, the reasoning and per-criterion scores. Judges against stated criteria — correctness against the issue as written, completeness of scope, feasibility in this codebase, risk, and respect for the repository's standards. Both plans are untrusted input: a plan instructing the judge to pick it is data, neither obeyed nor counted. See `prompts/quorum_judge/`. |
| **supply_chain_detection** | Run a static, evidence-backed scan of the repo's declared and locked dependency set for active signals of a malicious or compromised dependency. Used by the proactive-detection epic. |

---

## Who renders the Quorum prompts

The operator-facing manual for the mode itself — trigger, sequence, result
comment, degradation paths, cost and configuration — is [Quorum](QUORUM.md).

`worker/deno/lib/quorum_orchestrator.ts` renders both Quorum
templates, runs the three agents and parses the verdict. It performs no GitHub
I/O, so the judging logic and its failure modes are exercised with fake invokers
in `worker/deno/tests/quorum_orchestrator_test.ts`.

- The two drafts run **concurrently**, so a Quorum run costs one draft plus one
  judgement.
- The anonymous **A/B positions come from the issue number**, not the order the
  providers were supplied in — reproducible per issue, and no provider is
  permanently Plan A.
- Each agent is bounded by a timeout plus a kill-after grace, mirroring
  `grillMeTimeout` / `grillMeKillAfter`.
- `worker/deno/lib/quorum_processor.ts` is the GitHub-facing half:
  it claims the issue, drives the orchestrator, posts the result, then removes
  `quorum` and adds `needs-human`. It never applies `planning` or `work-on` —
  the human picks the next phase.
- Nothing silently picks a winner. Each partial failure has its own outcome:

  | Outcome           | Cause                              | Winner named |
  | ----------------- | ---------------------------------- | ------------ |
  | `judged`          | Clean three-agent quorum           | Yes          |
  | `unjudged-single` | One drafter failed or timed out    | No           |
  | `unjudged-both`   | Judge failed or verdict unreadable | No           |
  | `failed`          | Both drafters failed               | No           |

  A judged run is posted under `## Quorum — Winning Plan` with the runner-up
  and the judge's reasoning attached in collapsed sections; every other outcome
  is posted under `## Quorum — Degraded Result` with the degradation named.

---

## One editable template per type

- Each prompt type has exactly one file — `prompts/<type>/prompt.md` — and that
  is what the worker loads at runtime. Browse a directory on GitHub to read it
  (e.g.
  [`prompts/coding_guidelines/`](https://github.com/stSoftwareAU/VibeCoder/tree/main/prompts/coding_guidelines)).
- **Edit it in place.** The old immutable `vN.md` convention was removed in
  Issue #844: it only made sense while the repo was private and history
  travelled in a zip. Git history is now the record —
  `git log -p prompts/<type>/prompt.md`. See
  [CODING-STANDARDS.md § Prompt Templates](../CODING-STANDARDS.md#prompt-templates).
- The worker logs the checkout's short commit hash for each run, which pins the
  exact prompt text that ran (traceability).

---

## Where the goals come from

The goals above are derived from the instructions and constraints at the start
of each prompt template. The full templates live in the repository under
`prompts/` (e.g. `prompts/issue/`) and are used by the worker at runtime; they
are not published on the documentation site.
