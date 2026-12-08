# Escaped Regressions

> Issue #5695. This is guidance, not a gate. Nothing reads the record below to
> allow, block or sign off a pull request.

## Purpose

A fix PR can say why a confirmed regression got past the tests, review and
merge. A read-only report counts those records over a dated window, so repeat
failures become visible. The aim is to learn from escapes without adding a
routine check.

## When to record

- **Record** when the fixed defect is a **confirmed regression** of behaviour
  that used to work, or the issue is an **owner-scoped audit**.
- **Do not record** for any other fix. The block is optional, and unconfirmed
  suspicions are not recorded.

The block goes in `docs/archive/pr-summaries/pr-summary-<issue>.md` in the
repository being fixed.

## The block

Add a `## Escaped Regression` heading followed by exactly one `json` fenced
object. The reader ignores a heading inside any Markdown code fence (backtick or
tilde fences of any length), so keep the heading outside any fence. The numbers
below are illustrative.

````markdown
## Escaped Regression

```json
{
  "repo": "stSoftwareAU/VibeCoder",
  "contractKey": "lifecycle-ledger-dedup",
  "contract": "a ledger event is counted once per eventKey across host ledgers and retries",
  "classification": "regression",
  "scope": "confirmed",
  "introducedBy": "stSoftwareAU/VibeCoder#1200",
  "attributionGap": null,
  "detectedBy": "stSoftwareAU/VibeCoder#1234",
  "missed": {
    "tests": "the dedup test used one host ledger, so the cross-ledger path never ran",
    "review": "the diff showed the retry branch only, not the ledger merge",
    "merge": "no check at merge exercises this path"
  },
  "pattern": "untested-cross-source-path",
  "prevention": "regression test at the contract: an eventKey seen in two ledgers counts once",
  "confirmedAt": "2026-11-20"
}
```
````

All keys are required. An explicit `null` is the empty value.

| Field            | Meaning                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `repo`           | `owner/name` of the repository being fixed                                                                                       |
| `contractKey`    | lower-case slug that groups fixes to the same behaviour                                                                          |
| `contract`       | the affected contract, in words                                                                                                  |
| `classification` | `regression`, `pre-existing` or `authorised-behaviour`                                                                           |
| `scope`          | `confirmed` or `owner-audit`                                                                                                     |
| `introducedBy`   | `owner/name#<pr>`, `commit:<sha>` or `null`                                                                                      |
| `attributionGap` | `null` if `introducedBy` is set; if null, a reason (required for a regression, optional otherwise)                               |
| `detectedBy`     | `owner/name#<issue>` that surfaced the regression                                                                                |
| `missed`         | `{tests, review, merge}`: each a reason, or `null` if that safeguard was not in the path; a regression needs at least one reason |
| `pattern`        | `null`, or the root-mistake slug from the review-fleet-prs guidance ledger `## Target pattern`                                   |
| `prevention`     | the targeted prevention, see [Actionable prevention](#actionable-prevention)                                                     |
| `confirmedAt`    | ISO date                                                                                                                         |

## Classification

| Classification         | Use when                                                           | Escaped regression |
| ---------------------- | ------------------------------------------------------------------ | ------------------ |
| `regression`           | behaviour that used to work was broken by a change                 | yes                |
| `pre-existing`         | the defect is older than the behaviour's contract, or never worked | no                 |
| `authorised-behaviour` | the behaviour was an intended change the owner authorised          | no                 |

Unknown attribution is recorded explicitly, never guessed: set `introducedBy` to
`null` and give an `attributionGap` reason.

## Report and evidence snapshot

Run from `worker/deno`:

```bash
deno task regression-learning-report --evidence snapshot.json --summaries <dir> [--summaries <dir> ...] [--guidance guidance.jsonl ...] [host-ledger.jsonl ...]
```

`--summaries` reads each `pr-summary-<n>.md` directory, and the host ledgers are
the existing lifecycle ledgers. `--guidance` reads a review-fleet-prs guidance
ledger (`<logs>/review-fleet-prs/guidance.jsonl`) read-only, and may be
repeated. The report is read-only and files nothing.

An evidence snapshot has these keys, all required:

```json
{
  "start": "2026-10-01T00:00:00.000Z",
  "end": "2026-10-31T23:59:59.999Z",
  "source": "host ledger export, 2026-11-02",
  "historyComplete": true,
  "privateRepos": ["example-org/private-service"],
  "staleIssues": null
}
```

- `historyComplete` is `true` only when the ledgers cover the whole window.
- `privateRepos` lists the repositories to pseudonymise.
- `staleIssues` is `null` when there is no stale-issue list. The report then
  records an evidence gap, because the lifecycle ledger does not record issues
  caught before implementation. Otherwise give
  `[{repo, issueNumber, closedAt}]`.

## What the output means

- `counts`: `records` (read before the window and dedup), escaped regressions,
  pre-existing, authorised behaviour, unknown attribution, owner audits,
  `missedBy` (the non-null reasons per safeguard: tests, review and merge),
  duplicates ignored, invalid records and out-of-window records.
- `incidents`: one per `repo#fixIssue` plus `contractKey`.
- `repeatedFixes`: the same `repo` and `contractKey` on at least two distinct
  fix issues.
- `systemicPatterns`: a `pattern` on at least two distinct escaped-regression
  fix issues. This is recurrence evidence only. `guidance` is `null` when no
  guidance ledger is supplied; otherwise it gives `issues` (guidance issues
  tracked for the pattern), `retiredIssues` (those with a retire record) and
  `reviewHits` (distinct PRs with a hit for the pattern in the window). PR
  references are counted, never printed.
- `staleIssuesCaught`: stale issues caught before implementation, from the
  snapshot.
- `cost`: repair, CI and agent cost from the existing lifecycle reconciliation.
  `null` means unmeasured, not zero. Estimated API-equivalent USD is not a bill,
  and no wall-clock timing is reported.
- `evidenceGaps` and `limitations`: what the report could not measure or show.
  An invalid record's gap names its summary file path. When `privateRepos` is
  non-empty, the gap names "an unattributed summary" instead of the path.

Dedup rules:

- Ledger events are deduplicated by `eventKey` across host ledgers and retries.
- One incident per `repo#fixIssue` plus `contractKey`.
- Cost is counted once per unique fix issue.
- Repositories listed in `privateRepos` appear as `private:<digest>`, with
  numbers and free text removed. In free text, a private `owner/name` mention is
  replaced along with any `#<digits>` straight after it, whatever follows.

The absence of a record is not the absence of a regression.

## How the evidence is used

```mermaid
flowchart LR
    F["Confirmed regression<br/>fix PR summary"] --> R["regression-learning-report"]
    L["Lifecycle ledgers"] --> R
    G["Guidance ledgers<br/>(one per reviewing machine)"] --> R
    R --> P["systemicPatterns"]
    P --> D["review-fleet-prs step 3<br/>ownership and dedup"]
    D --> V["VibeCoder improvement<br/>or guidance fix"]
```

`systemicPatterns` are recurrence evidence for review-fleet-prs step 3. When a
guidance ledger is supplied, a pattern with no tracked guidance issue is listed
as an evidence gap that names that step; the report itself routes nothing.
Filing still goes through that step's two outcomes, its ownership search,
`guidance.ts track` and `hit`, and its private-repo rules. The report files
nothing.

## Actionable prevention

- For a product regression, the prevention is a regression test at the contract,
  in the fix PR. Write it failing against the unfixed base, then fix, then run
  the relevant regression suite (see the TDD rules in
  [Coding Standards](../CODING-STANDARDS.md)).
- A responsible mechanism is corrected only through review-fleet-prs step 3's
  two outcomes: a worker defect, or guidance that causes the mistake.
- Never add a routine gate, check or sign-off. No mutation testing, fuzzing or
  coverage-gap campaign starts from this record.

## Limitations

- The report reads the block as written and does not re-verify it. The absence
  of a record is not the absence of a regression.
- Ledgers cover only what they recorded, so `staleIssuesCaught` depends on the
  snapshot. Costs are estimated API-equivalent USD, not a bill.
- The guidance ledger is per machine, so supply every reviewing machine's
  ledger. Hits are counted once per distinct PR.
- Private repositories are pseudonymised, and `pattern` counts depend on
  consistent slugs.
