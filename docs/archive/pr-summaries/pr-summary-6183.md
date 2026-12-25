## Summary

Readies the `deno-audit` template for its first adoption. The adoption itself
has to happen in another repository, through that repository's own pull request.
An issue run may write only to its own issue's repository, so no fleet
repository runs the workflow yet. Adoption should also wait until this change
has merged and `DENO_ADVISORY_TOOL_COMMIT` has moved to it.

- **Manual run.** The template had no `workflow_dispatch` trigger, so the manual
  run this issue asks for was impossible. It has one now; only the `track` job
  runs on it, and only from the default branch.
- **Existing gates left alone.** A Deno run of `advisory-track` closed the
  `crates.io:` tracking issues a repository's `cargo-audit` workflow had filed.
  It now reconciles only the ecosystems it scanned.
- **Checkable scheduled run.** `advisory-track` now prints the lockfiles it
  scanned; before, a clean run listed none.
- **Suggested required checks.** The issue `workflow-sync` files would have
  suggested requiring `track`, which is always skipped on a pull request. It no
  longer does.
- **Runbook.** "Adopting the Deno template" in `docs/ADVISORY-LIFECYCLE.md`.

Part of #6183

## Spec

### Intent and Rationale

- In a Deno/Rust repository, the kind #5939 asks for, the tracker fault would
  have closed the Cargo workflow's issues weekly and had them filed again. That
  breaks "leave that repository's existing security gates as they are" and the
  no-duplicate criterion.
- The template was rehearsed against public fleet repositories first, so faults
  surfaced here and not in the adopting repository.

### Essential Design Decisions

- **`DENO_ADVISORY_TOOL_COMMIT` is not moved here.** It names a merged commit,
  and this one is not merged yet. Adopters get the tracker changes only once it
  moves, so that is step 1 of the runbook and the next increment of this issue.
- **The branch guard has no parentheses**
  (`github.ref_type == 'branch' && github.ref_name == …default_branch`), so the
  existing `eventIfRefusal` can read it. `required_status_check_guidance.ts` now
  calls that function in place of its own pattern.
- **Trade-off:** if a repository drops its last `Cargo.lock` from `--locks`,
  `advisory-track` no longer closes its open `crates.io:` issues.
- **Not fixed:** the `deno-audit` and `npm-audit` templates both track `npm:`
  advisories and would close each other's issues. Filed as #6194; the runbook
  says to avoid that pairing.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@5a02cd7653cc — since
  2026-12-25T01:10:26Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `deno.lock` is named without a directory
  and is not a file at the root of main, so it was not checked. Classification:
  **actionable**. The overlapping commit (#6182) adds the template this issue
  depends on. Checked by hand: no commit since then touches either `deno.lock`
  in this repository.
- The best first adopters found are the public `stSoftwareAU/NEAT-AI-Refinery`
  and `stSoftwareAU/NEAT-AI-Predict`: Rust with a `cargo-audit` workflow, a
  nested `parity/deno.lock` with its own `deno.json`, and no Deno audit. Neither
  has a root `deno.json`, so `workflow-sync` files no request there and the
  template is copied by hand.
- `stSoftwareAU/GRQ-validation` is a weaker choice. Its only `deno.lock` is at
  the root, so its scheduled run cannot show that nested lockfiles are found,
  and it already runs plain `deno audit` as a step of `deno-quality.yml`.
- The block on adopting from this run is the per-run write-repo allowlist
  (`SECURITY.md`, `worker/deno/lib/write_repo_allowlist.ts`). GitHub reports
  `push: true` on `GRQ-validation`, but that does not lift it.
- Two public repositories, `GRQ-FX-validation` and `NEAT-AI-Examples`, already
  have a `deno-audit.yml`. Both run plain `deno audit`, not this template, so
  their runs are not evidence for this issue.
- This repository's manifests declare no `stSoftwareAU/*` dependency, so the
  cross-repository pull request path does not apply.

## Evidence

Backend and workflow-template change; no UI. The figures below come from a
**local rehearsal, not GitHub Actions runs**: the template's own rendered steps,
run under bash with live OSV data and a `gh` stub that kept issues in a local
file, so nothing was written to GitHub.

| Rehearsal                                                                                    | Result                                                                                                  |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Four public fleet repositories, test merge with unchanged lockfiles (pinned tool commit)     | base was the merge's first parent; every lockfile `pass`; exit 0                                        |
| VibeCoder as the audited repository (pinned tool commit)                                     | both nested lockfiles found                                                                             |
| Synthetic repository gaining two nested lockfiles with a known advisory (pinned tool commit) | both named, exit 1                                                                                      |
| `track` three times on that repository (pinned tool commit)                                  | 2 issues created, then only updated                                                                     |
| `track` with no network (pinned tool commit)                                                 | failed, no issue written                                                                                |
| `track` beside a seeded Cargo tracking issue                                                 | pinned commit: closed it. This branch: left it open, no duplicate on the second run, 3 lockfiles listed |

`actionlint` passes on the rendered template.

`advisory-qualify` at the pinned tool commit, with the current default branch of
`NEAT-AI-Refinery` and then `NEAT-AI-Predict` as both base and candidate, found
`parity/deno.lock` and returned `pass`, exit 0, in each.

`#6194: deno-audit and npm-audit close each other's npm tracking issues in one repository`

```mermaid
flowchart LR
    PR[pull_request] --> A["audit<br/>contents: read"]
    S[weekly schedule] --> T["track<br/>issues: write"]
    M["workflow_dispatch<br/>default branch only"] --> T
    T --> N["npm: issues"]
    T -. no longer touches .-> C["crates.io: issues<br/>(cargo-audit workflow)"]
```

<!-- vibe-quality-gate-skipped reason="no runway for a third full run" -->

The full gate was not run on the final commit. It takes 21 minutes here and did
not fit before the finish deadline. `./quality.sh` passed on commit `70e8279c85`
(checkov and config integration skipped: not available in this container). The
two commits after it change `required_status_check_guidance.ts`, export
`eventIfRefusal`, and reword the template's `track` condition and their tests.
On the last code commit, the 40 test files that use the changed modules passed
(1444 tests), as did the type check, lint and format check.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **missing** — A pull request run compares the exact base with the merge
  candidate, and passes when the lockfiles are unchanged. — reviewer: missing —
  reason: external: a maintainer, or a fleet run claimed on an issue in the
  chosen repository, adopts the template there and reads its `audit` job
  (runbook steps 2 and 3); rehearsed locally only
- **missing** — The scheduled run finds every nested `deno.lock` and writes
  issues only from its own job. — reviewer: missing — reason: external: needs
  the first Monday 06:00 UTC run of an adopting repository with a nested
  `deno.lock`, read by someone with access to it (runbook step 6), after
  `DENO_ADVISORY_TOOL_COMMIT` moves to a commit with this change
- **missing** — A repeated run opens no duplicate tracking issue. — reviewer:
  missing — reason: external: a maintainer, or a fleet run claimed on an issue
  in the adopting repository, runs the workflow twice by hand and compares the
  counts (runbook steps 4 and 5); rehearsed locally only
- **missing** — The evidence recorded here names no private repository,
  dependency or finding. — reviewer: missing — reason: external: whoever
  completes the adoption records its runs on this issue as counts and
  conclusions (runbook step 7); the rehearsal evidence above names public
  repositories only, and no dependency or finding
- **unrequested** — `advisory-track` reconciles only the ecosystems it scanned —
  reviewer: unrequested — reason: without it, adoption in a Deno/Rust repository
  closes the issues of its existing Cargo audit gate, which the issue says to
  leave as it is
- **unrequested** — the suggested required checks leave out every job that never
  runs on a pull request, for all workflow templates and the Gitleaks drift
  findings — reviewer: unrequested — reason: the new `track` condition would
  otherwise have made `track` a suggested required check

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the runbook said an unchanged lockfile always passes —
  evidence: `docs/ADVISORY-LIFECYCLE.md:469` — reason: fixed in this diff
- **violation** — the runbook's `workflow-sync` sentence omitted when no issue
  is filed — evidence: `docs/ADVISORY-LIFECYCLE.md:458` — reason: fixed in this
  diff
- **violation** — the new `track` condition made `track` a suggested required
  check — evidence: `worker/deno/lib/required_status_check_guidance.ts:111` —
  reason: fixed in this diff
- **violation** — a second `if:` matcher beside `eventIfRefusal`, which also
  misread a compared group — evidence:
  `worker/deno/lib/required_status_check_guidance.ts:111` — reason: fixed in
  this diff, the matcher is deleted and `eventIfRefusal` is called
- **violation** — no test reached the changed helper through its callers —
  evidence: `worker/deno/tests/required_status_check_guidance_test.ts` — reason:
  fixed in this diff
- **violation** — comments said requiring a skipped job blocks merges, but
  GitHub reports it as successful — evidence:
  `worker/deno/lib/required_status_check_guidance.ts:44` — reason: fixed in this
  diff
- **clean** — one owner per rule, retired pattern deleted, dummy and "how"
  tests, edited expectations still go red, named tests exist, nothing exists
  only for a test, stubs, docs sweep, insertion points, Australian English,
  least-privilege permissions, commit safety

The worst issue on the Spec axis is that no adoption has happened yet. The worst
on the Standards axis was the duplicate matcher, now removed.

## Test Plan

- `worker/deno/tests/advisory_track_test.ts`
  - New: a run leaves another ecosystem's issue open and closes a resolved one
    of its own, in both directions. Failed before the fix (`closed`, expected
    `open`).
  - The nested `--locks-root` test also asserts the scanned lockfiles are
    listed. Failed before the change.
  - Existing coverage of repeated runs: "a repeated observation updates the
    existing issue instead of creating".
- `worker/deno/tests/deno_audit_template_5939_test.ts`
  - One expectation replaced: `track.if` was schedule only. "Run it once by
    manual dispatch" makes that untrue. The new exact value still fails if the
    schedule arm or either branch term is dropped, and the permission,
    `audit.if` and pinned-commit assertions are kept.
  - Added: the trigger list, and a second lockfile in the scheduled-run test.
- `worker/deno/tests/required_status_check_guidance_test.ts`
  - New: the `deno-audit` template suggests only `Deno Audit / audit`. Failed
    before the fix.
  - New: one workflow holding both kinds of condition. Left out: manual only,
    schedule or manual, folded, and continued on the next line. Kept: any that
    can run on a pull request, and forms the reader cannot decide, such as
    `(…) == false`.
  - New, through the callers: `issueBody`, `issueBodyPartial` and
    `scanGitleaksDrift` do not suggest a job that never runs on a pull request.
- Corpus check of the suggested names, `main` against this branch, over every
  template and this repository's own workflows (33 files): 3 names dropped, each
  a job that is skipped on pull requests; none added.
- Rule owner: `eventIfRefusal` in `worker/deno/lib/aws_emulator_in_ci_check.ts`.
  Call site moved to it: `checkNamesFromWorkflow`. `runsOnPullRequest` in
  `worker/deno/lib/ci_deno_warmup.ts` answers a similar question with the
  opposite default for unreadable conditions, and is unchanged.

**Not done:** no adoption, no GitHub Actions run of the template, and no full
gate on the final commit. **Remaining risk:** adopting before
`DENO_ADVISORY_TOOL_COMMIT` moves would still close Cargo tracking issues.
