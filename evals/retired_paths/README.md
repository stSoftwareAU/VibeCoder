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
    P --> G[Subscription text edit]
    G --> I[Shared isolated runner]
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
use that harness's container supervisor, resource bounds and protected parent;
there is no generated-code execution fallback on the host.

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
stay fixed. At most one repair fits inside the original budget; isolated
execution has the shared separate 60-second bound. No best-of sampling occurs.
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

## Observed results, 21–22 December 2026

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

Later explicit invocations on 22 December 2026 used the same implementation
hashes:

| Host | Invocations | Container runtime | `claude auth status --json` |
| --- | --- | --- | --- |
| `vibe-coder-45830` | a run and a retry | none on PATH | `loggedIn: false` |
| `vibe-coder-21465` | one run | none on PATH | `loggedIn: false` |
| `vibe-coder-92938` | two runs | none on PATH | `loggedIn: false` |
| `vibe-coder-3380` | one run | none on PATH | `loggedIn: false` |
| `vibe-coder-26598` | one run | none on PATH | `loggedIn: false` |

Each exited 2 at preflight with the same message and all 36 cells unknown, and
none of their artefacts was kept. The artefacts compared from the first
`vibe-coder-45830` run, the `vibe-coder-21465` run, both `vibe-coder-92938`
runs, the `vibe-coder-3380` run and the `vibe-coder-26598` run matched
`comparison-20261221.json` apart from timings (`recordedAt` and the `elapsedMs`
fields). With no subscription
login, installing a container runtime on those hosts would not by itself have
let those agent runs complete the comparison.

Owner step: on a machine with Docker or Podman running, the worker image
installed and a Claude subscription login (`claude auth status --json` reports
`loggedIn: true`, `authMethod: "claude.ai"`, `apiProvider: "firstParty"` and a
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
| [AutoTrader #7946](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/7946), [#8011](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8011) and [#7380](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/7380) | Historical purge/architecture evidence; AutoTrader #8011 now tracks deployed/replay verification of the newer rule | Open [AutoTrader #8011](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8011), [AutoTrader #8808](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8808) and [AutoTrader #8802](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8802) |
| AutoTrader `crates/api/src/decision_reason.rs:546` | `MARGIN_FLOOR` still formats the old cushion-percent floor for named refusal causes; whether historical decoding needs each branch remains in the existing audit | Open [AutoTrader #8802](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8802) explicitly names this reader; no duplicate removal request |
| AutoTrader `crates/broker/src/margin_lines.rs:325` | Buying power still bounds purchase availability; this is a legitimate broker constraint, not proof of obsolete arithmetic | Current intent preserves broker constraints; no removal requested |
| [AutoTrader #8009](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8009) and `crates/infra/tests/retired_intent_rules.rs` | Day P&L tests now reject the superseded session-gain headline; remaining deployed evidence is separately tracked | Open [AutoTrader #8009](https://github.com/stSoftwareAU/GRQ-AutoTrader/issues/8009); no restoration of obsolete tests |
| Merged [AutoTrader PR #8014](https://github.com/stSoftwareAU/GRQ-AutoTrader/pull/8014) | Actual CI repair after the intent split; historical repair evidence, not a measured effect of this corpus | Completed PR; no new repair ticket |
| VibeCoder #5976 and `CODING-STANDARDS.md`, Writing a gate over text | Narrow obsolete parser guidance remains owned there; two shell readers alone do not establish semantic redundancy | Open #5976 |
| VibeCoder #5871 and `prompts/pr_feedback/prompt.md:20` | The unconditional Markdown formatter clause still conflicts with repository formatter scope | Open #5871 |

Prioritisation is bounded: margin-reader work has direct money risk and an
existing cleanup owner; the two guidance issues already document recurrence
across independent PRs. Their historical rework counts are issue evidence, not
new fleet measurements here. No new backlog or recurring scan was created.
Issue #5853 retains incident-learning ownership and #6047 material/scoped review.
Issues #5947 and #5948 own implementation-test and review-test guidance;
issue #5847 owns the broader reviewer benchmark. This work supplies reusable
fixtures and uses the existing capability harness instead of constructing their
review pipelines.

## New-module security review

- `worker/deno/lib/retired_paths_fixture.ts`: bounds replies to 96 KiB and 24
  text files; path segments reject traversal, absolute/hidden paths and
  backslashes before files enter a fresh directory. Config failures are explicit.
- `worker/deno/lib/retired_paths_eval.ts`: public synthetic inputs only;
  generated code uses the shared containment boundary. Host self-test callers
  pass fixed reviewed corpus sources. Cleanup removes only directories the
  evaluator created. Missing execution, billing or model evidence is unknown.
- `worker/deno/lib/retired_paths_eval_cli.ts`: strict native argument parsing,
  explicit live/model opt-in, no GitHub writes; mismatched fixtures exit 1 and
  unavailable live measurements exit 2 with the recorded cause.

Not checked: generated-code runtime execution on this host, live model outcomes,
production deployment/replay evidence and fleet-wide effects. These remain
unknown; deterministic fixture success does not establish them.
