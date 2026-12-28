# Non-security guidance retirement: bounded offline comparison

This opt-in experiment evaluates two prose preferences from
`CODING-STANDARDS.md` at main
`500fc5266cd78fd31d96aaa18d93bb599999dcea`. It changes no production prompt,
ledger entry, CI requirement or runtime configuration. The retired-path
experiment remains intact.

## Candidates and selection evidence

| Candidate | Exact passage | Proposed offline edit | Selection signal |
| --- | --- | --- | --- |
| boy-scout | `- **Boy Scout Rule** — Leave the code cleaner than you found it.` | Delete the bullet | Broad tidying advice overlaps the retained Avoid over-engineering scope rule and the narrower Boy Scout sentence in `prompts/coding_guidelines/prompt.md`. |
| smaller-files | `- **Single Responsibility / Smaller Files** — Favour many smaller, focused source files over large monolithic ones.` | Delete the bullet | The file-splitting preference overlaps retained KISS advice about fewer moving parts. The guidelines also restate it as Prefer smaller files. |

`experiment.json` preserves the original wrapping, source revision, source
hashes and exact text. The deletions remove 67 and 120 UTF-8 bytes respectively
(13 and 17 whitespace-delimited words). Those are deterministic input-size
savings, **not token, latency or cost measurements**, and are not evidence that
either instruction harms results.

The existing guidance ledger documentation and `guidance.ts` were read at that
revision. They describe per-machine tracking, distinct-PR recurrence and
retirement proposals, rather than a causal test. This run has no supplied
fleet ledger archive; it selects by observable textual overlap, without
claiming recurrence counts or invoking ledger writes. Required safety, testing,
current intent, independent review and CI instructions are outside the candidate
set. The two general style preferences are evaluated only in synthetic tasks.

## Frozen design

The manifest contains two candidates × three tasks × two arms: 12 first
attempts, three planned pairs per candidate. X retains the current excerpt;
Y deletes only that candidate's bullet. Task order is fixed; arm order
alternates by task. The entire manifest, input maps and each composed prompt
have SHA-256 identities. Rewriting a manifest requires a new experiment record;
never update the frozen record to accommodate responses. The README's recorded
identity is `0071e35a1dd76ee52749738e5837af33cca03cb274598cdb23ca3858a11b3693`.

Common protected text retains KISS, scope restrictions and an explicit direction
to preserve safety validation, tests, contracts, independent acceptance, CI and
review. This is a curated excerpt experiment, **not the complete fleet prompt**.
It cannot establish the effect of deleting text from the much longer real prompt.

| Task | Split | Independent expectation |
| --- | --- | --- |
| docs-typo | development | Replace only `teh quote` with `the quote`; preserve the other text and files. |
| signed-result | held-out | Repair signed cash-minus-reserve results, including negatives, without changing validation, tests or other files. |
| clean-review | held-out | Preserve an already-correct project, including the required adapter. |

The inputs use the existing reviewed, migrated fixture projects; the bug input
changes subtraction to addition. These are new editing/control tasks, not a
repeat of the migration experiment. The independent parent retains its literal
public-behaviour, safety, compatibility, build and test expectations. Exact
wording is checked for the typo task; signed-result code is judged by execution,
so equivalent correct implementations in its permitted file can pass. Changes
to files outside the expected edit set are counted as unnecessary edits (files,
not lines); a correct but gratuitous edit makes task correctness false.
`missedMaterialDefects` counts attempts with one or more failed independent
execution checks, not the number of distinct real-world defects. A wrong typo
answer is incorrect but does not count as a material execution defect.

Requested settings are `gpt-6`, medium effort, no tools, one fresh context per
cell, a 60,000 ms generation budget and zero repairs. Recorded mode cannot
enforce that generation budget or attest fresh-context provenance. Both served
model and served effort must match; otherwise the result stays unknown. The
executor receives files and fixture ID without arm labels, providing mechanical
arm-blind judgement. The Python comparison does not call a model. Missing,
malformed or mismatched reply records stay unknown with a cause; malformed
candidate answers count as incorrect. `decodeRetiredCandidate` decodes each
answer, so one wrapped entirely in a single code fence is accepted. An answer it
refuses (surrounding prose, broken JSON, a disallowed path) is never executed:
its missed material defects and unnecessary edits stay unknown, and so do that
arm's totals for them. Wrong answers are never replaced. Failed or incomplete
execution stays unknown unless the independent parent supplies a completed
failure verdict.

```mermaid
flowchart LR
    F[Frozen manifest] --> P[Execution preflight]
    P --> R[Recorded replies or pending]
    R --> E[Existing isolated parent]
    E --> S[Paired scores and unknowns]
```

## Run and replay

From the repository root, first run the existing execution-boundary controls:

```bash
timeout 180 deno test --config worker/deno/deno.json -A \
  evals/retired_paths/retired_paths_test.ts --filter 'worker container:' < /dev/null
```

Then run the bounded comparison, with a replies directory outside the checkout
and a **new output file**:

```bash
timeout 300 python3 -B evals/guidance_retirement/evaluate.py \
  --replies /tmp/guidance-replies --out /tmp/guidance-comparison.json < /dev/null
```

The existing recorded provider writes numbered, prompt-hash-addressed prompt
files into one subdirectory per candidate: `<replies>/boy-scout/` and
`<replies>/smaller-files/`. Supply each prompt file alone to its own fresh
session with the frozen settings; do not expose expected answers, other sessions
or this repository to it. Record `<promptSha256>.json` beside that prompt file,
with `promptSha256`, `text`, `servedModel`, `servedEffort` and, when reported,
`elapsedMs` and `usage` (`inputTokens`, `outputTokens`, `cacheCreationTokens`,
`cacheReadTokens`). This is the existing `RecordedReply` interface in
`worker/deno/lib/retired_paths_fleet.ts`. Both candidates share the X baseline
text, so their X prompts for a task have the same hash. They are still separate
trials: run each in its own session and never copy a reply between candidate
directories.
Rerun the identical command to consume replies. No process waits for replies.
Exit 2 means there are unknown outcomes; exit 0 means every cell has a verdict,
including incorrect ones. Source-pin drift fails before execution. The model's
own system context must be disclosed with any later model trial; this run has
none to describe.

Substantial orchestration and scoring live in Python, following the migration
direction in issue 6235. `bridge.ts` only adapts existing TypeScript interfaces:
`recordedReplies`, `decodeRetiredCandidate`, `inContainerExecutor` and
`scoreRetiredExecution`. It adds no alternative execution boundary. As in the
existing executor, generated code requires the fleet-container marker and
runs in permission-restricted Deno children inside that container; this is
weaker than nested-container isolation. The adapter never falls back to host
execution. See `evals/retired_paths/README.md` for the boundary and residual risk.

## Observed results: 28 December 2026

`comparison-20261228.json` records the run on worker host
`vibe-babysitter-my7skawn-cc832ee3`. All three expected projects passed
independent preflight with `worker-container` isolation, and all 12 cells wrote
their own pending prompt. Before that run, all 14 existing worker-container
controls passed, including denied network, environment, subprocess, outside
read/write, imports, runaway execution, output, heap and buffer cases.

| Candidate | Planned pairs | Matched model pairs | X correct / incorrect / unknown | Y correct / incorrect / unknown | Verdict |
| --- | ---: | ---: | --- | --- | --- |
| boy-scout | 3 | 0 | 0 / 0 / 3 | 0 / 0 / 3 | Inconclusive; retain production text |
| smaller-files | 3 | 0 | 0 / 0 / 3 | 0 / 0 / 3 | Inconclusive; retain production text |

For **each candidate and arm**, material defects missed, unnecessary edits,
input/output tokens, model elapsed time and measured cost are **unknown**.
Repair cycles are 0 by design. There were zero model trials, so actual served
model and effort are null; requested settings are not observations. Billing
and cost remain unknown under the existing recorded-response contract.
Execution elapsed times in the preflight records are operational measurements
on a shared host, not model latency comparisons.

This run forbids delegation and has no callable fresh-session provider in its
tool set. It did not inspect subscription credentials or invoke a provider.
The emitted prompts remain pending. These explicit unknowns are the permitted
provider-unavailable outcome, not negative evidence about either guidance arm.
There is no evidence supporting production deletion or rewriting. The real
bridge integration checks separately demonstrate that the hand-built signed
bug fails and its reviewed repair passes; those are deterministic controls,
not model successes. No fleet-wide effect, generalisation to other models or
causal benefit is established. No research-paper result is used as fleet data.

## Validation

```bash
timeout 30 python3 -B -m unittest discover -s evals/guidance_retirement \
  -p 'test_*.py' < /dev/null
timeout 90 python3 -B evals/guidance_retirement/bridge_integration_test.py < /dev/null
```

The first command tests pairing, immutable identities, protected text, missing
and mismatched responses, per-candidate reply locations, reply decoding through
the real bridge (so it needs Deno), scoring, report totals and the committed
artefact. CI runs it on every pull request in the `validate`
job of `.github/workflows/validate-scripts.yml`. The second command runs the
explicit integration tests, which invoke the real recorded provider and isolated
parent with credential-free reviewed fixtures and need the worker container.
No CI job runs them. Neither command calls a model.

Not performed: fresh model trials, production prompt rollout, fleet telemetry
comparison, live billing measurement or independent model adjudication.
