# Reviewer shadow evaluation (Issue #6048)

An offline check of whether a filter could have spared authors some review
findings without losing one that mattered. It looks at findings after they were
posted. You run it by hand. Its own command, the offline reviewer-context
evaluation and the read-only scoped-review study use it. Nothing that reviews,
posts, labels or merges loads it, so it cannot change, delay or fail a review. A
test checks that the worker's static imports and the review skill do not load
it.

It is off unless you run it. There is no setting that turns it on in the fleet,
and using its answer in a live review would need a separate owner decision.

**Nothing has been measured on live reviews yet.** The committed
`self-test.json` replays written examples through the rules. It shows that the
rules and the scoring work, and where the rules fall short. It says nothing
about the reviewer.

## Classes

| Class | Meaning | A filter would |
| --- | --- | --- |
| `material` | A real defect the change introduces or exposes | Keep it |
| `unknown` | The evidence does not settle it | Keep it |
| `duplicate` | The same defect as an earlier finding in the review | Drop it |
| `stale` | Already fixed at the reviewed head | Drop it |
| `unsupported` | Wrong, or about code that is not there | Drop it |
| `out-of-scope` | Real, but there before the change and not exposed by it | Drop it |
| `nit` | True, with no effect on behaviour, safety or upkeep | Drop it |

A finding about security, secrets or lost data is never given a class that would
drop it. It becomes `unknown` instead.

## The rules

The rules use only the finding and the commits. They call a finding:

- a **duplicate** only if an earlier one has the same file, line and wording.
  Another problem on the same line stays separate;
- a **nit** only if the reviewer labelled it so;
- **stale** if the code it quotes was in the base or an earlier reviewed head
  and is gone from the file now;
- **unsupported** if the file or the quoted code is nowhere in the change;
- **out of scope** if it quotes a file the change leaves alone and names nothing
  the change does. If it does name something, the change may have exposed the
  defect, so it is `unknown`;
- **material** if it quotes a line the change adds.

They cannot tell a wrong claim about real code from a right one, or see that two
wordings describe one defect. `wrong-but-quotes-the-change` and
`same-defect-reworded` record both limits.

## Running it

From `worker/deno`. The replay needs no model, network or credential:

```sh
deno run --frozen --lock=deno.lock --allow-read --allow-write --allow-env \
  lib/reviewer_shadow_cli.ts
```

To observe findings already posted, give it the review log
(`<logs>/review-fleet-prs/log.jsonl`) and local clones that hold the reviewed
commits:

```sh
deno run --frozen --lock=deno.lock --allow-read --allow-write --allow-run=git \
  --allow-env lib/reviewer_shadow_cli.ts \
  --shadow-log /path/to/log.jsonl --out /path/to/shadow.jsonl \
  --clone owner/name=/path/to/clone --sample-percent 20 --max-findings 50
```

It only reads the log, never fetches, and uses the rules alone. No finding or
source leaves the machine. The output names repositories and pull requests but
holds no finding text or code. Keep it out of this repository if any of them is
private. A finding without its commits is `unknown`.

Each finding is recorded once for each pull request and head. Sampling goes by
the finding's id, so a second run neither picks again nor counts twice.

`--labels labels.json` gives your own judgements by finding id, in the form
`{"<id>": {"class": "stale", "severity": "none", "evidence": ["…"]}}`. Class
them from the code or a test, not from whether the finding was dismissed.
Without labels, precision and recall stay `null`, which means unknown.

`--live-model claude-… --out …` asks a model on your Claude subscription about
the committed public examples only. It is refused together with `--shadow-log`.
`--max-findings` caps the calls, and it stops after two failures in a row. A
late, malformed or unsupported reply is `unknown`.

## Reading the result

`baseline` is the unchanged reviewer, which keeps every finding. `candidate` is
what the filter would have kept. Both are scored on the same adjudicated
findings.

- **Precision** is material findings kept over all findings kept.
- **Recall** is material findings kept over all material findings, for critical
  and other material findings separately. **Critical misses** are listed by id.
- **False blocks** are reviews with nothing material that would still block.
- `estimatedAvoidableFindings` is an estimate of what a filter might have spared.
  It is not a saving.
- `measured` counts reviews, repeat reviews and changes requested in the log.
  The log holds no time, tokens or cost, so those are `null`.
  The scoped `pr-completion-report --study` reports agent and follow-on cost
  where lifecycle records supply it.

| Recommendation | What to do |
| --- | --- |
| Inconclusive | Adjudicate more findings. Change nothing. |
| Do not adopt | The filter dropped a material finding. Keep the reviewer as it is. |
| No benefit shown | It spared nothing. Keep the reviewer as it is. |
| Worth a larger sample | Repeat on real findings, then ask the owner. |

A negative or inconclusive result is a result: record it and leave the reviewer
unchanged.

For the scoped-review before/after study, `pr-completion-report --study` can
read adjudicated `ShadowRow` records in the protocol's optional `shadow` array.
It calls the same `summariseShadow` scorer, limits rows to explicitly public
repositories, and publishes aggregate precision, recall, false blocks and
critical-miss counts. It withholds finding ids and text. These are paired
filter scores on existing observations, separate from the historical-brief
replay in `evals/reviewer_accuracy`; they are not measured savings or live
suppression. See the [dated report](../../docs/audits/scoped-review-2026-12-28.md).
