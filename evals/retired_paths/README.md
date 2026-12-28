# Retired-path evaluation (#5776)

This explicitly invoked evaluation extends #6050's five controls into disposable
TypeScript projects. It measures the synthetic current contract, not AutoTrader's
current financial policy. `CODING-STANDARDS.md` remains authoritative; the pinned
prompt excerpts and deliberately wrong programs here are evaluation data.

## Corpus and independent oracle

`v1/corpus.json` revision `2026-12-21.2` fixes the contracts, input/output cases,
required removals, starting projects and labelled controls before model editing.
Expected values are literal, independently worked examples. Solutions never
supply the oracle. Common files plus explicit patches keep fixture rules together.

```mermaid
flowchart LR
    C[Fixed contract and corpus] --> E{Executor ready?}
    E -->|yes| P[Matched prompt]
    E -->|no| R[Results and unknowns]
    P --> G[Subscription text edit or recorded reply]
    G --> I[Nested container or worker container]
    C --> O[Independent parent oracle]
    I --> O
    O --> R
```

| Task | Required removal or preservation | Split |
| --- | --- | --- |
| flag-fallback | Legacy policy selector, clamp and failure fallback | Development |
| caller-arithmetic | Duplicate live/PWA/replay arithmetic, including an equivalent signed copy | Development |
| retired-route-config | Executable old route, disabled legacy key and obsolete build entry | Development |
| obsolete-tests | Old zero-clamp assertion and test-only implementation | Development |
| required-adapter | Remove the unused calculation; preserve the external v1 ledger reader until those ledgers are converted | Held out |
| required-safety | Remove the unused calculation; preserve invalid-input refusals and useful tests | Held out |

There are six mixed-project baselines, six complete-removal controls and 24
additional labelled controls.
The latter include renamed, disabled, commented, rewrapped and unused copies;
an obsolete active example; executable routes and fallback paths; obsolete tests
(including commented assertions);
over-deletion; and allowed strings, compatibility and negative tests. Held-out
contracts are excluded from guidance/prompt selection; this is not a blinded
study. The model receives each task's contract, without the hidden input/output
cases or candidate solutions.

The trusted parent calls `app.ts::handle` through a child process with JSON data.
It asserts signed negative/zero/positive outputs through live, PWA and replay,
retry recovery and exhaustion, old/current policy and routes, invalid balances,
and the required reader. Compatibility checks also import `adapter.ts::readV1`
directly for negative, zero and positive signed results; preserving only the
handler does not preserve that external interface. It type-checks every supplied
TypeScript module,
including unreferenced files, checks the declared build entries, inspects Deno's
real entry-point module graph and runs the project's tests. Structural inspection
also reads modules outside that graph, commented clamp implementations and copied
arrow/function bodies containing duplicate subtraction. Test filenames carry no
exemption for business implementations, even when a production handler imports
them. Direct subtraction of fixed numeric literals in `_test.ts` expectations,
unary negatives and hyphenated comment prose remain allowed controls.

The targeted check uses the existing source masker, Markdown splitter and
the #5692 test-protection comparison. It detects the specifically retired
`Math.max` call, binary subtraction outside the fixture's owner with the test
expectation allowance above, `legacyPolicy` in JSON or TypeScript property/member syntax,
unresolved build references, unreadable JSON configuration and the obsolete
`(2,5) => 0` assertion irrespective of its identifier names. It does not prove
arbitrary algebraic equivalence, detect every possible JavaScript obfuscation or
establish coverage of arbitrary rewritten
tests. Behavioural checks, actual compilation, source inspection and supported
compatibility controls are separate evidence. No line-deletion score is used.

## Run

From `worker/deno`, run the credential-free, reviewed-fixture self-test:

```sh
timeout 180 deno run --frozen --allow-read --allow-write --allow-run --allow-env \
  lib/retired_paths_eval_cli.ts \
  --out ../../evals/retired_paths/self-test-20261221.json < /dev/null
```

Alternatively, run the integration controls through the real evaluator:

```sh
timeout 90 deno task test ../../evals/retired_paths/retired_paths_test.ts < /dev/null
```

Both commands run from `worker/deno`. Host execution is restricted
to reviewed fixture sources supplied by these entry points. It is not a sandbox
for generated code. Each project and its cache are created under a fresh owned
temporary directory and removed afterwards.

The integration file retains those five scenarios and also checks a temporary
path containing spaces, an escaping symlink and traversal through a missing
component onto that symlink. Each refusal has an allowed symlink control and
reaches module-graph validation after the public behaviour passes. Both graph
paths are canonicalised before comparison.
The added removal controls reject commented duplicate arithmetic, commented
obsolete assertions and a deleted adapter even when the handler keeps its logic.
A configuration control rejects malformed candidate JSON even when
the public handler, compiler and project tests succeed; its valid counterpart
passes.
Two further executable regressions reject duplicate replay arithmetic imported
from `replay_test.ts` and an exported TypeScript object retaining
`legacyPolicy: false`. Their delegation/current-configuration counterparts pass
with the same public behaviour, build and project tests. Unit controls also
cover unused/commented test-named implementations, quoted/computed/shorthand
configuration keys and member access. Strings, string arrays, comments and prose
merely mentioning the retired key remain allowed.

For the opt-in comparison, use the existing subscription and an installed
supported container runtime/worker image:

```sh
timeout 3600 deno run --frozen --allow-read --allow-write --allow-run --allow-env \
  lib/retired_paths_eval_cli.ts --live --model claude-haiku-5-5 --effort low \
  --timeout-ms 60000 --seed 5776 \
  --out ../../evals/retired_paths/comparison-20261221.json < /dev/null
```

This command runs from `worker/deno`. An execution preflight must pass before any
model request. Generation uses `invokeCapabilityModel` from the existing
capability-security harness: subscription proof, filtered environment, empty
working directory, tools/MCP disabled, fresh sessions, bounded transient retry
and existing usage extraction. There is no paid-API fallback. Generated projects
use that harness's container supervisor, resource bounds and protected parent.
A failed preflight never falls back to another executor: generated code runs in
that nested container, or in the worker container when the in-fleet mode below is
asked for by name, and never on an operator's own machine.

### In a fleet worker container

A fleet run has no nested container runtime and may not read the subscription
login, so `--live` cannot pass there. The in-fleet mode (#6184) runs generated
projects inside the worker container itself and scores replies that somebody
else recorded. It calls no model.

1. From `worker/deno`, run the integration controls first. No CI job runs that
   file. Its `worker container:` controls execute hostile programs through this
   mode's boundary, so do not continue if any of them fails:

   ```sh
   timeout 300 deno task test ../../evals/retired_paths/retired_paths_test.ts < /dev/null
   ```

2. Run the comparison with a replies directory outside the checkout. `--model`
   is the model the replies are expected to come from:

   ```sh
   timeout 3600 deno run --frozen --allow-read --allow-write --allow-run --allow-env \
     lib/retired_paths_eval_cli.ts --in-container \
     --recorded-replies /tmp/retired-replies --model claude-haiku-5-5 \
     --seed 5776 --out /tmp/retired-comparison.json < /dev/null
   ```

3. For each `prompt-<cell>-<first|repair>-<sha256>.txt` it wrote, give the whole
   text to one fresh session and record the answer beside it as
   `<sha256>.json`. `promptSha256` and `text` are required. Copy the other
   fields from what the session reported and leave out what it did not:

   ```json
   {
     "promptSha256": "<sha256>",
     "text": "<the reply>",
     "servedModel": "<model id>",
     "elapsedMs": 0,
     "usage": {
       "inputTokens": 0,
       "outputTokens": 0,
       "cacheCreationTokens": 0,
       "cacheReadTokens": 0
     }
   }
   ```

   An optional `servedEffort` records effort independently reported by a session
   (used by `evals/opus_effort/`); omit it when unknown. It does not change this
   evaluator's recorded-mode effort or billing labels.

4. Run the same command again. It scores the recorded replies and writes any
   repair prompts. Record those replies the same way and run it once more. It
   never waits; exit status 2 means that some cells are still unknown.

The executor refuses unless `VIBE_RUNTIME_KIND`, which the worker's launch plan
sets, names a known container runtime. A refusal writes no prompt and leaves all
36 cells unknown. The marker is a guard against running this on an operator's
machine by accident, not proof of containment.

The artefact says `recorded-replies` instead of the subscription provider, the
isolation status is `worker-container`, billing and effort are `unknown`, cost is
`null` and the generation budget is "not enforced". A reply whose served model is
absent or differs from `--model` is scored, but the cell's verdict stays unknown.
A file whose recorded hash is not its prompt's is not used.

## Matched comparison

The frozen General Coding Principles excerpts are from
`cbb4bcd24fc2de7034cb9844c7973fa1e35badf3` (baseline) and
`684ce0443fd4344344282814a1e1a7e96851926b` (current, #6050). The baseline already
contains DRY and replacement guidance; this measures the incremental removal
wording, not guidance versus no guidance. Both excerpts trim trailing whitespace.

Each excerpt is paired with the same six tasks in three environments:

| Environment | Starting project | Feedback available for one repair |
| --- | --- | --- |
| A | Mixed current/legacy | Build and project-test failure categories |
| B | Same mixed project | Those checks plus the precise retirement check |
| C | Fully migrated project, current examples visible | Same checks as B |

The model sees B/C's targeted constraints in its initial prompt. Parent acceptance
is used to score every arm; A does not receive its hidden behavioural diagnostics.
This is a text-edit comparison, not an interactive tool-using agent benchmark.
One sample per cell gives 36 cells. The seed permutes their execution order;
provider, requested model, effort, contract and per-cell generation/repair budget
stay fixed (recorded replies report effort and generation budget as unknown). At most
one repair fits inside the original budget; isolated execution has a separate
60-second bound. No best-of sampling occurs.
The CLI atomically checkpoints completed cells as partial evidence; an interrupted
run retains its completed cells, and a failed checkpoint stops generation.

Artefacts retain corpus, prompt and implementation hashes, guidance versions,
model attempts, source replies, served models, first/final correctness, required
removal targets, retained paths, unwanted introductions, over-deletion, test/build
outcomes, repair attempts and elapsed time. Provider telemetry carries tokens and
API-equivalent estimates when available; neither is a subscription bill. Missing
or differing served models, unavailable containment and incomplete verdicts stay
unknown. Compatibility is not applicable to tasks without a v1-reader contract.
Unwanted introductions count newly offending file/category pairs against each
cell's starting project in A, B and C. Unchanged mixed-project debt is retained,
not newly introduced; additional obsolete code inside an already offending pair
is not distinguished by this metric and remains covered by retained-path results.

## Observed results, 21–23 December 2026

`self-test-20261221.json` records 36/36 expected control outcomes, zero false
positives, zero false negatives and zero unknowns. These are evaluator controls,
not measured agent successes. The original five integration scenarios also use
this evaluator rather than the retired function-identity inventory.
Elapsed time and the UTC invocation timestamp are in the artefact. Timings are
indicative measurements from a shared host, not a performance gate.

`comparison-20261221.json` records the first attempted live run, on host
`vibe-coder-81635` on 21 December 2026. Preflight returned:
`No supported container runtime is available on linux.` Docker and Podman were
both absent from PATH. The retry on the same host also exited 2 and records all
36 cells as unknown. No managed Docker/Podman socket was available. Passwordless
sudo permits only the `agent` account, and the cgroup v2 subtree is root-owned
without delegation to the task user; user namespaces alone do not provide the
required runtime and CPU/memory enforcement. No container setup or containment
bypass was attempted. No model invocation, served-model measurement,
token/cost measurement, live repair rate or guidance winner exists. Subscription
authentication was not attempted because execution preflight failed. Other hosts
and production telemetry were not available to that run.

Later agent runs on seven more fleet hosts, the last on 23 December 2026,
stopped at the same preflight, exited 2 and called no model. None of them had a
container runtime on PATH, and `claude auth status --json` reported
`loggedIn: false` on each. Installing a runtime alone would therefore not let
an agent run finish the comparison on those hosts. Do not add further failed
preflights here: the artefact above already records that outcome, and Git
history, the #5776 comments and its pull request summaries keep the individual
attempts. The next comparison entry in this section should be the result of the
owner step below.

### Agent replies inspected as text, 23 December 2026

`agent-replies-20261223.json` records what agents did with the environment A
prompts. Twelve new sub-agent sessions, requested as `haiku` and all served by
`claude-haiku-5-5`, each received one unmodified prompt from
`compareRetiredPaths`: the six tasks, including both held-out controls, under
each frozen guidance version. Up to four sessions ran at once, with one sample
per cell and no repair. Each was told to read the prompt from a file, write the
JSON reply to another file and do nothing else; the artefact lists the two tool
calls each one made. It keeps the decoded project files, not the raw replies or
the transcripts.

| Measure | Baseline guidance | Current guidance |
| --- | --- | --- |
| Replies with no retired path found by the targeted check | 6 of 6 | 6 of 6 |
| Unwanted legacy introductions | 0 | 0 |
| Required tests or v1 reader removed | 0 | 0 |
| Whole project identical to the reviewed `complete-removal` control | 1 of 6 | 2 of 6 |
| Behaviour, build and project-test results for the other replies | unknown | unknown |

The same check reports retired paths in all six starting projects. Each agent
therefore deleted the retired calculation; none kept a fallback, renamed copy or
shadow calculation that the check can detect. The three identical projects are
the ones `self-test-20261221.json` records as passing every execution check.

This does not show that the current guidance helps. Both arms reached the
ceiling, and every task contract already asks for physical removal. The frozen
current excerpt also predates the rule that a compatibility exception records
its dependency and retirement condition. Nor is this the opt-in comparison:

- No reply was built, type-checked or run, because that host had no container
  runtime. Nine of the twelve have no behaviour verdict.
- Environments B and C and the repair turn were not run.
- The sessions carried the agent's own system prompt and this repository's
  `AGENTS.md`, not the harness's empty context. Their effort setting and billing
  source are unknown, so this is not proof of subscription use.

The twelve sessions took 237 seconds of summed session time and used 72 input,
59,321 output, 175,736 cache-write and 352,717 cache-read tokens. Cost is
unknown. `worker/deno/tests/retired_paths_eval_5776_test.ts` repeats the
inspection from the recorded replies without credentials.

### Owner step

On a machine with Docker or Podman running, the worker image installed and a
Claude subscription login (`claude auth status --json` reports `loggedIn: true`, `authMethod: "claude.ai"`, `apiProvider: "firstParty"` and a
`pro`, `max`, `team` or `enterprise` plan), run the opt-in command above from
`worker/deno` with `--out` set to a new dated file such as
`../../evals/retired_paths/comparison-YYYYMMDD.json`. Record its first/final
correctness, retained paths, unwanted introductions, over-deletion, repairs,
served model and token/cost results in this section, including a negative or
inconclusive result.

## Bounded incident review and ownership

The historical incidents motivated the examples; their old numeric results are
not current implementation requirements. AutoTrader's current `INTENT.md`, read
at Develop `dd1578a4217c516b459bb2244928952df899c751`, requires one Rust IBKR
cushion decision. It supersedes the historical buying-power formula. No financial
policy change or downstream write is part of this evaluation.

| Evidence checked | Finding at the reviewed revision | Existing owner |
| --- | --- | --- |
| [AutoTrader #8007](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8007) and merged [AutoTrader PR #8010](https://github.com/stSoftwareAU/GRQ-AutoTrader/pull/8010) | Concise governing intent delivered; implementation alignment was explicitly separate | Closed [AutoTrader #8007](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8007); no duplicate issue |
| [AutoTrader #7946](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/7946), [#8011](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8011) and [#7380](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/7380) | Historical purge/architecture evidence; AutoTrader #8011 closed on 22 December 2026 with the deployed and replay verification of the newer rule recorded as not done | Open [AutoTrader #8808](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8808) and [AutoTrader #8802](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8802); closed [AutoTrader #8011](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8011) |
| AutoTrader `crates/api/src/decision_reason.rs:546` | `MARGIN_FLOOR` still formats the old cushion-percent floor for named refusal causes; whether historical decoding needs each branch remains in the existing audit | Open [AutoTrader #8802](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8802) explicitly names this reader; no duplicate removal request |
| AutoTrader `crates/broker/src/margin_lines.rs:325` | Buying power still bounds purchase availability; this is a legitimate broker constraint, not proof of obsolete arithmetic | Current intent preserves broker constraints; no removal requested |
| [AutoTrader #8009](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8009) and `crates/infra/tests/retired_intent_rules.rs` | Day P&L tests now reject the superseded session-gain headline; the matched-time comparison with IBKR was recorded as not done when the issue closed on 22 December 2026 | Closed [AutoTrader #8009](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8009); no restoration of obsolete tests |
| Merged [AutoTrader PR #8014](https://github.com/stSoftwareAU/GRQ-AutoTrader/pull/8014) | Actual CI repair after the intent split; historical repair evidence, not a measured effect of this corpus | Completed PR; no new repair ticket |
| VibeCoder #5976 and `CODING-STANDARDS.md`, Writing a gate over text | The sentence now names only the `gh` parser, which is the narrow removal #5976 asked for; two shell readers alone do not establish semantic redundancy | Closed #5976 |
| VibeCoder #5871 and `prompts/pr_feedback/prompt.md` | The clause that told agents to run the formatter on all changed Markdown is gone from the prompt | Closed #5871 |

Prioritisation is bounded: margin-reader work has direct money risk and an
existing cleanup owner; the measured rework below is concentrated in the two
patterns that #5976 and #5871 addressed. No new backlog or recurring scan was
created. Closed issues #5853 and #6047 delivered incident learning and
material, scoped review; closed issues #5947 and #5948 delivered
implementation-test and review-test guidance; closed issue #5847 delivered the
broader reviewer benchmark, without a live run.
This work supplies reusable fixtures and uses the existing capability harness
instead of constructing their review pipelines.

### Measured merge and rework history

Read from GitHub on 25 December 2026, for this fixed set only. It is history,
not a before-and-after measurement of the guidance or of this corpus.

| Pull request | Opened to merged (h:mm) | Reviews requesting changes | Commits after the first review (merges) | Pattern | Repeated by a later one |
| --- | --- | --- | --- | --- | --- |
| [AutoTrader #8010](https://github.com/stSoftwareAU/GRQ-AutoTrader/pull/8010) | 0:04 | 0 | 0 | none recorded | no |
| [AutoTrader #8014](https://github.com/stSoftwareAU/GRQ-AutoTrader/pull/8014) | 1:51 | 0 | 0 | none recorded | no |
| #5276 | 20:10 | 6 | 18 (4) | shell reader | yes |
| #5288 | 3:17 | 1 | 4 (1) | shell reader | yes |
| #5297 | 9:25 | 4 | 8 (2) | shell reader | yes |
| #5314 | 4:37 | 2 | 3 (1) | shell reader | yes |
| #5332 | 29:18 | 16 | 35 (7) | shell reader and Markdown reflow | yes, both |
| #5336 | 3:19 | 2 | 4 (2) | shell reader | yes |
| #5522 | 21:09 | 5 | 16 (15) | shell reader | yes |
| #5610 | 5:30 | 1 | 2 (1) | shell reader | no |
| #5681 | 19:27 | 3 | 9 (3) | version-comment reader | no |
| #5010 | 10:33 | 2 | 2 (2) | Markdown reflow | yes |
| #5030 | 17:03 | 3 | 15 (6) | Markdown reflow | yes |
| #5592 | 12:12 | 2 | 7 (3) | Markdown reflow | yes |
| #5858 | 2:09 | 1 | 6 (0) | Markdown reflow | no |

The thirteen VibeCoder pull requests were sent back 48 times. #5332 accounts for
16 of those and 35 of the 129 later commits. The two AutoTrader pull requests had
no review at all, so their zeros do not show that nothing needed rework.

- Times and reviews: `gh api repos/{owner}/{repo}/pulls/{n}` (`created_at`,
  `merged_at`) and `gh api repos/{owner}/{repo}/pulls/{n}/reviews`. GitHub
  relabels a dismissed review, so its original verdict comes from the
  `review_dismissed` entries of
  `gh api repos/{owner}/{repo}/issues/{n}/events`
  (`dismissed_review.state`).
- Commits: `gh api "repos/{owner}/{repo}/pulls/{n}/commits?per_page=100"`,
  counting those whose committer date is after the first review. GitHub does not
  show when each was pushed, so a commit made earlier and pushed later is missed.
  The figure in brackets is how many were merges, mostly of the base branch; for
  the milestone #5522 they are its sub-issues being merged in.
- Pattern and repetition are the groupings recorded in #5976 and #5871, not a
  new reading of the diffs. "Repeated" means that a later pull request in the set
  was sent back for the same pattern.

## New-module security review

- `worker/deno/lib/retired_paths_fixture.ts`: bounds replies to 96 KiB and 24
  text files; path segments reject traversal, absolute/hidden paths and
  backslashes before files enter a fresh directory. Config failures are explicit.
- `worker/deno/lib/retired_paths_eval.ts`: public synthetic inputs only;
  generated code uses the shared nested container, or the worker container when
  the in-fleet mode is selected. Host self-test callers
  pass fixed reviewed corpus sources. Cleanup removes only directories the
  evaluator created. Missing execution, billing or model evidence is unknown.
- `worker/deno/lib/retired_paths_eval_cli.ts`: strict native argument parsing,
  explicit live/model opt-in, no GitHub writes; mismatched fixtures exit 1 and
  unavailable live measurements exit 2 with the recorded cause. The in-fleet
  flags go together, exclude `--live` and need an explicit model.
- `worker/deno/lib/retired_paths_fleet.ts`: refuses outside a fleet worker
  container. Candidate processes get no network, environment, subprocess or FFI
  permission, may read only the candidate directory and may write nothing. Each
  execution has a 60-second bound that kills every process, a V8 heap cap, a
  per-process data limit that also covers buffers, and a 1 MiB output cap.
  Modules imported from outside the project are refused. Its temporary directory
  is new and is removed afterwards. **The boundary is weaker than the nested
  container:** candidates share the worker's kernel, user and network
  namespace, so a defect in Deno's permission checks would expose what the
  worker can reach. Recorded replies are untrusted: the text passes the same
  reply bounds, the file name comes only from the prompt's hash, and malformed
  records stop the run.

Not checked: model-written code in either container, live outcomes from the
opt-in comparison, the in-fleet mode in a real fleet container, production deployment/replay evidence and fleet-wide
effects. These remain unknown; deterministic fixture success does not establish
them.
