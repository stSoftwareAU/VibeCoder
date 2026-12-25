# Incident Reviews

> Issue #5853. This is guidance, not a gate. No check, merge, release or
> deployment waits for a review.

A significant failure should leave the system stronger, not just repaired. An
incident review looks at what the system allowed to happen. It never judges a
person, model or agent, and it does not guess what an agent was thinking.

**Make things safe first.** Contain the failure and restore safe operation
before writing anything. A suspected security incident follows the
[agent-incident runbook](../SECURITY.md#agent-incident-runbook) first.

## When to write one

| Write a review | Do not |
| --- | --- |
| The owner asks | A red CI check |
| A production failure, or a near miss that could have been one | A transient retry |
| Corrupted or invalid data or models | One isolated bug: its regression test and pull request are enough |
| A security or permission failure | |
| An unsafe automated action | |
| Significant lost work or compute | |
| A regression that spoils the evidence for a decision | |
| The same class of bug fixed in two places | |

What could have happened counts as well as what did.

The depth follows how far the harm could reach, not how annoying it was:

| Reach | Example | Depth |
| --- | --- | --- |
| Direct | Code that trades real money or changes production | Full, near misses included |
| Shared | A library, data set, model or delivery path that others use | Full if it did harm, short for a near miss |
| Local | One tool or one repository's own workflow | Short |

A short review uses the same template with a sentence or two in each section.

## How to run one

1. Ask by opening an issue in the affected repository that says what happened
   and links this page. The [weekly retro](RETRO-SCAN.md) also raises one when it
   comes across a finished fix for a failure in the left column above.
2. Search for a review of the same cause first. If there is one, add this
   occurrence to it rather than starting another.
3. Collect evidence that already exists: the issue, pull requests, commits, check
   runs and logs. Say what is missing. A gap is a finding, not something to fill
   with a guess.
4. Write the review from the template below as
   `docs/incidents/<yyyy-mm-dd>-<cause>.md` in the affected repository.
5. Open or link one issue for each preventive action, after checking that none
   exists.
6. Close the review when each action has been shown to work where the failure
   happened. A merged fix or a finished document does not show that.

```mermaid
flowchart LR
    F["Failure"] --> S["Make it safe"]
    S --> Q{"Significant, repeated<br/>or requested?"}
    Q -- no --> T["Regression test<br/>and pull request"]
    Q -- yes --> D{"Same cause<br/>reviewed before?"}
    D -- yes --> U["Update that review"]
    D -- no --> R["Write a review"]
    U --> A["Linked actions"]
    R --> A
    A --> V["Shown to work,<br/>then closed"]
```

To route several failures at once, or check a finished review, run from
`worker/deno`. Both only read files:

```bash
deno task incident-review --events events.json --reviews ../../docs/incidents
deno task incident-review --check ../../docs/incidents/2026-12-21-stale-price.md
```

Each event gives a `ref`, `kind`, `reach`, `cause`, `requested`, `oldPath` and
`oldPathNeededBy`. `FailureEvent` in
[`incident_review.ts`](../worker/deno/lib/incident_review.ts) defines them. Use
the same `cause` slug each time a class of failure happens, because it is how
repeats are found.

## Choosing the action

Ask what would catch this **class** of failure next time. Choose the first of
these that fits:

1. **Remove the cause.** If an old implementation, example, test, setting or
   instruction misled the change, name the current requirement and delete what it
   replaced at its owner. Git keeps the history. The
   [coding standards](../CODING-STANDARDS.md#coding-principles) already require
   this for each change; Issue #5776 covers it across the organisation.
2. **Check it.** Add one narrow deterministic check of the real effect, such as a
   negative test, a fault-injection test or an alert.
3. **Make it hard to get wrong.** Use a simpler owner or a safer interface.
4. **Correct an instruction**, only when it is wrong or contradicts another. On
   its own it does not close a review.

Keep an old path that a current contract still needs. Record what needs it and
what will retire it. Old code that has nothing to do with the failure gets one
targeted issue; it does not hold up the change at hand.

Do not add a rule that says to be careful, repeat a rule that exists, or change
an expected result to match the broken behaviour.

After the action lands, look for the same cause again in the
[escaped regression report](ESCAPED-REGRESSIONS.md) and the review guidance
ledger. If it came back, reopen the review.

## Template

````markdown
# Incident: <what the system did, in a few words>

## What happened

<Effect, who or what it reached, how it was noticed and made safe. Say what
worked.>

## Timeline

<UTC times with links to commits, runs and issues.>

## Cause

<Confirmed causes, each with its evidence. Then hypotheses, marked as such.>

## Why nothing caught it

<Which tests, reviews or alerts could have, and why each did not.>

## What is not known

<Missing evidence, uncertain impact. "Nothing known to be missing" if so.>

## Record

```json
{
  "cause": "stale-price-fallback",
  "refs": ["owner/repo#123"],
  "status": "open",
  "recovery": null,
  "actions": [
    {
      "kind": "remove",
      "issue": "owner/repo#124",
      "owner": "pricing",
      "evidence": null
    }
  ]
}
```
````

- `recovery` and each action's `evidence` say what showed it, with a link. They
  stay `null` until something has.
- `kind` is `remove`, `check`, `fix` or `instruction`.
- `status` becomes `closed` only when none of them is `null`.

## Private evidence

Keep a review in the repository it is about. If that repository is private, a
public one such as VibeCoder gets only the general lesson: no repository name,
log text, account, figure or link. Never put a secret in a review.

## Using this in another repository

- Link this page from the repository's own `AGENTS.md` or coding standards. Do
  not copy it.
- Keep reviews in `docs/incidents/`, where people and agents already read. Do not
  paste them into prompts.
- State the repository's reach from the table above, so the depth is settled
  before something breaks. A repository that trades is direct. Shared libraries,
  data and models are shared.
- The repository's owner decides when to adopt it. Nothing here grants an agent
  new permissions or lets it act on production.
