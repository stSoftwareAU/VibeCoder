## Summary

Second increment of this issue: the `deno-audit` template now runs advisory
commands that are safe to adopt beside an existing audit workflow. No fleet
repository runs it yet. That needs a pull request in another repository, which
an issue run in this one cannot raise.

- **Pin moved.** `DENO_ADVISORY_TOOL_COMMIT` is now the merge of #6195, which
  also contains #6194. Adopters get a tracker that leaves other workflows'
  issues open and lists the lockfiles it scanned.
- **Workaround removed.** The `gh` wrapper that hid older `npm-audit` and
  `cargo-audit` issues from the previous pin is gone, with its stand-in tests.
- **Runbook.** Step 1 of "Adopting the Deno template" is now a command that
  prints the template. Step 2 no longer warns against the `npm-audit` template.

Part of #6183

## Spec

### Intent and Rationale

- #6195 could not move the pin, because the pin has to name a merged commit. It
  recorded the move as the next step here, and #6194 said to delete the wrapper
  at the same time.

### Essential Design Decisions

- The pin is now what protects other trackers' issues, so its comment lists what
  the commit must contain. No committed test runs the pinned commit: test
  checkouts are shallow, and `CODING-STANDARDS.md` rules out tests that need
  history. The comment says to run the rendered `track` step before moving it.
- A `deno-audit` workflow copied from an older template keeps the older command
  until it takes the current one. None is recorded.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@563041d17517 — since
  2026-12-25T01:10:26Z (issue opened) — 2 overlapping, 0 cited by an owner, 1
  delivered by this issue — INCOMPLETE: `deno.lock` is named without a directory
  and is not a file at the root of main, so it was not checked. Classification:
  **actionable**. #6182 adds the template and #6198 (Issue #6194) made this pin
  move possible; neither contradicts the issue. `deno.lock` there means the
  adopting repository's file, not one in this repository.
- The suggested first adopters are still the public
  `stSoftwareAU/NEAT-AI-Refinery` and `stSoftwareAU/NEAT-AI-Predict`. Each has a
  nested `parity/deno.lock`, a `cargo-audit` workflow and no Deno audit. Neither
  has a root `deno.json`, so `workflow-sync` files no request there.
- This run may write only to this repository, whose manifests declare no
  `stSoftwareAU/*` dependency, so the cross-repository pull request path does
  not apply. `route-issue --dry-run` for the adoption returned `ambiguous` and
  would file nothing, so the hand-off below uses `gh issue create`.

## Evidence

Backend and template change; no UI. These figures are from a **local rehearsal,
not GitHub Actions runs**: the rendered steps under bash, with the real pinned
commit checked out, live OSV data, and a `gh` stub keeping issues in a file.

| Rehearsal with the new pin                                    | Result                                                               |
| ------------------------------------------------------------- | -------------------------------------------------------------------- |
| `audit`, both suggested adopters, unchanged lockfile          | base was the merge's first parent; `parity/deno.lock` `pass`; exit 0 |
| `audit`, synthetic repository gaining 2 vulnerable lockfiles  | both nested lockfiles named; exit 1                                  |
| `track` on that repository, beside 3 issues of other trackers | 3 of 3 lockfiles listed; 1 issue created; the 3 others stayed open   |
| the same `track` again                                        | that issue updated, none created                                     |

The same `track` step on the **old** pin without the wrapper closed the
`cargo-audit` issue and took over an `npm-audit` one, so the pin is what
protects them. `actionlint` passes on the rendered template.

[Shard 4 of 4](https://github.com/stSoftwareAU/VibeCoder/actions/runs/51862747365/job/160341310972)
timed out on the second rotation in
`worker/deno/tests/agent_run_credential_5879_test.ts`. That test uses a fake
clock and test minters. It does not render or run the advisory workflow.
The [same shard on the PR merged into main](https://github.com/stSoftwareAU/VibeCoder/actions/runs/51857595528/job/160324842854)
passed. Both local shard attempts passed the rotation test, then encountered
unrelated Claude runner failures and a Deno 2.9.9 test permissions panic.
The full gate remains unconfirmed.

Issues cited:
`#6194: deno-audit and npm-audit close each other's npm tracking
issues in one repository`;
`#5939: Finish fix-aware fleet CVE lifecycle
acceptance left incomplete by #5717 / #5915`.

**Ready hand-off.** Run this after the merge, from `worker/deno` on `main`. The
command that builds the file was tested; the last line was not run.

````bash
deno eval 'import { WORKFLOW_SPECS } from "./lib/workflow_definitions.ts";
console.log(WORKFLOW_SPECS.find((s) => s.id === "deno-audit")
  .template.trimEnd());' > /tmp/deno-audit.yml
{ echo 'Add this file, verbatim, as `.github/workflows/deno-audit.yml` in one pull request, and leave every existing workflow as it is. Then follow steps 3 to 7 of "Adopting the Deno template" in `docs/ADVISORY-LIFECYCLE.md` of stSoftwareAU/VibeCoder, recording the runs on stSoftwareAU/VibeCoder#6183.'
  echo; echo '```yaml'; cat /tmp/deno-audit.yml; echo '```'; } > /tmp/adopt.md
gh issue create --repo stSoftwareAU/NEAT-AI-Refinery --label work-on \
  --title "Adopt the Deno advisory workflow" --body-file /tmp/adopt.md
````

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **missing** — A pull request run compares the exact base with the merge
  candidate, and passes when the lockfiles are unchanged. — reviewer: missing —
  reason: external: a maintainer runs the hand-off command under Evidence, and
  the `audit` job of the resulting pull request is read (runbook step 3);
  rehearsed locally only
- **missing** — The scheduled run finds every nested `deno.lock` and writes
  issues only from its own job. — reviewer: missing — reason: external: needs
  the first Monday 06:00 UTC run in the adopting repository (runbook step 6);
  rehearsed locally only
- **missing** — A repeated run opens no duplicate tracking issue. — reviewer:
  missing — reason: external: someone with write access to the adopting
  repository runs the workflow twice by hand and compares the counts (runbook
  steps 4 and 5); rehearsed locally only
- **missing** — The evidence recorded here names no private repository,
  dependency or finding. — reviewer: missing — reason: external: whoever
  completes the adoption records its runs on this issue as counts and
  conclusions (runbook step 7); the rehearsal above names public repositories
  only
- **unrequested** — the `gh` wrapper and its three tests are removed — reviewer:
  unrequested — reason: it only worked around the previous pin, and its comment
  said to remove it when the pin moved
- **unrequested** — `docs/ADVISORY-LIFECYCLE.md` on older installed templates
  and on running beside `npm-audit` and `cargo-audit` — reviewer: unrequested —
  reason: the pin move made the old sentences false
- **unrequested** — the runbook command that prints the template — reviewer:
  unrequested — reason: the suggested adopters get no `workflow-sync` issue to
  copy it from

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the pin's required content was documented but not validated,
  and the rewritten test runs this checkout, not the pin — evidence:
  `worker/deno/lib/workflow_definitions.ts:1491` — reason: fixed in this diff by
  the reviewer's alternative, as shallow checkouts rule out an offline test: the
  step was run against the real pin (Evidence) and the comment states the limit
- **violation** — "The next update of an issue by its own tracker writes the
  field" was false for an older template — evidence:
  `docs/ADVISORY-LIFECYCLE.md:684` — reason: fixed in this diff
- **clean** — dead code, one owner per rule, fail loud, workflow permissions and
  secrets, dummy and "how" tests, named tests exist, nothing only for a test,
  private temporary directories, macOS-portable shell, insertion points, stale
  wording, provenance, Australian English

The reviewer also noted that no test drove a failed issue listing through
`advisory-track`; one was added. These fixes were not sent back for a second
review. The worst issue on the Spec axis is that no adoption has happened. The
worst on the Standards axis is that only a manual rehearsal checks the pin.

## Test Plan

The targeted `deno task test:unit` run passed all 118 tests in the three
advisory suites below and `agent_run_credential_5879_test.ts`. Both new
template tests also passed against the base command during implementation.

The new pin makes the wrapper obsolete. The rendered step now invokes the
tracker directly, so there are no intercepted calls to forward. The three
stand-in tests were replaced as follows.

- Hiding older issues is obsolete. Running the checkout's tracker must close
  only its own resolved issue. Covered by
  `worker/deno/tests/deno_audit_template_5939_test.ts::deno-audit template: a run closes its own resolved issue and leaves npm-audit's and cargo-audit's open, whether or not their marker names a tracker (Issues #6194, #6183)`.
  The mixed-writer case is covered by
  `worker/deno/tests/advisory_lifecycle_test.ts::Issue #6194: an older marker's tracker comes from the body lines`.
- Passing a full listing through the wrapper is obsolete. The tracker must
  refuse a possibly truncated listing before writing, covered by
  `worker/deno/tests/advisory_track_test.ts::an issue listing that fills the limit fails naming it and writes nothing`.
- The wrapper no longer propagates listing errors. The rendered command must
  still fail without writes, covered by
  `worker/deno/tests/deno_audit_template_5939_test.ts::deno-audit template: a failed issue listing fails the run and writes nothing (Issue #6194)`.

**Not done:** no adoption and no GitHub Actions run of the template. **Remaining
risk:** a later pin move is protected only by the rehearsal its comment asks
for.
