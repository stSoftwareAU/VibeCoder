# Matched Opus effort comparison

This one-off experiment for issue #6264 reuses the retired-path evaluator,
recorded replies, the subscription-only provider and the capability-security
container runner. It adds no task, CI stage, service or routing change.

## Frozen protocol

Eight synthetic public tasks cross Deno/Rust, implementation/CI repair and
simple/harder cases. `fixtures.ts` builds them from existing reviewed fixtures:
Deno uses `flag-fallback` and `retired-route-config` from the retired-path
corpus; Rust uses the capability-security resource-update libraries. CI variants
add a missing public export or unresolved return type to the starting project.
The harder Rust task begins with two missing authorisation guards; the simple
task retains those guards but lacks the successful return. These are small
source repair exercises, not representative whole-repository incident
reproductions. No private issues, source, credentials or fleet transcripts enter
the prompts.

The starting projects and contracts are embedded in the record. SHA-256 pins
cover the corpus, evaluator, provider, routing, pricing and tool manifest. The
source baseline is `34ae778b1ab2`; local comparison code is pinned by content.
Seed 6264 permutes 28 cells once. Each task receives explicit `claude-opus-5-6`
at medium, high and xhigh. The unconfigured production defaults resolve through
`PHASE_MODEL_DEFAULTS`, `PHASE_EFFORT_DEFAULTS` and `CURRENT_TIER_MODELS`:
Opus/high implementation is already an arm; Sonnet/high adds four CI controls.
Deployment-specific overrides are outside this sample.

One fresh tool-free provider session per attempt receives only the contract and
initial project. Answers, acceptance cases and evaluator source stay out of its
empty working directory. At most one repair receives the previous answer and a
failure notice. There is no best-of selection. Generation, authentication and
provider retries share a 120-second cell lease; checks receive the remaining
lease, capped by the existing 60-second executor. Infrastructure retries and
cleanup retain that executor's existing bounds. The 20-minute experiment lease
stops new work; executor retries and cleanup may extend wall time beyond that
lease. The reproduction command adds a hard 1260-second supervisor cap; the
checkpoint retains interrupted planned cells. Metered spend authorised: USD 0.
The provider must prove subscription billing; it has no metered fallback. Each
language executor must pass its reviewed reference preflight before its
candidate sessions start. A failed preflight blocks only that language.

```mermaid
flowchart LR
    F[Frozen tasks and seeded arms] --> P[Per-language preflights]
    P -->|available| G[Fresh subscription session]
    G --> E[Existing contained acceptance]
    E -->|first failure| R[One repair within lease]
    R --> E
    P -->|unavailable| U[Affected cells explicitly unmeasured]
    E --> A[Checkpoint raw evidence and matched summary]
    U --> A
```

Deno scoring calls `scoreRetiredExecution`, including behaviour, safety,
compatibility where required, build, tests, test protection and obsolete path
inspection. Rust calls `scoreTestOutput` on the protected parent's functional
and two security tests after compilation; the privileged-field test probes both
a changed role and the existing role value. Rust scope preservation is unknown;
obsolete deletion is not applicable there. These checks do not prove every
possible error string, validation or scope requirement. Neither language's green
build alone is correctness. Candidate sessions cannot edit CI or production
files; semantic safety within their submitted code is assessed only to the
extent of those acceptance checks. These coverage limits remain visible rather
than being inferred from successful compilation.

Requested and observed model/effort are separate. Every invocation must report
both, plus completed acceptance scoring, to enter a matched denominator.
Provider attribution is retained separately as `provenance`. Acceptance skipped
at the deadline is interrupted; unavailable acceptance stays unavailable.
Unscored cells retain raw attempt usage, generation time, elapsed time and cost
observations, but contribute no matched correctness, elapsed time or cost. The
current live provider extracts served models but does not expose observed
effort: that remains unknown. A separate `effortUnverified` group reports scored
cells with matching served models but missing effort, including its own
first/final correct counts, elapsed time and known-cost subtotal with priced
denominator. Fallbacks and unknown models enter neither group. This compares
requested arms without establishing which effort was actually served. Malformed
Deno edits are incorrect answers and may receive the one repair; executor
failures remain unavailable. Recorded replies can carry independently reported
`servedEffort`; copying the request into that field is not evidence. A mismatch
is fallback, excluded from matched scores even if its raw acceptance succeeds.
Failed, unavailable, interrupted and metadata-unknown runs remain in the planned
denominator. Attempts retain usage, API-equivalent estimates and generation time
where reported; quota is unknown. Recorded mode labels its generation budget
unenforced and separates recorded generation time from scoring wall time.

## Review rerun

`comparison-review-6308.json` records the corrected bounded subscription-first
attempt. Deno preflight passed and all 14 Deno cells attempted subscription
proof; each reported "Claude subscription proof unavailable in the isolated
invocation environment". Rust preflight lacked containment and blocked only its
14 cells. No candidate answers were generated. The CLI returned 2, retaining an
inconclusive result and explicit unmeasured cells. Production routing remains
unchanged.

## Historical result, 28 December 2026

`comparison-20261228.json` is historical evidence pinned to the implementation
at recording time, before the replay/scoring corrections. Its unavailable
outcomes and recomputed denominators remain unchanged. It records one
preflight-bounded attempt on `vibe-coder-36588`, starting 16:33 UTC. Deno's
reviewed reference passed through `worker-container` isolation. Rust refused
because neither Docker nor Podman was on PATH. The independent integration
controls passed 27/27, including network, environment, subprocess, filesystem,
output, memory and timeout refusals. Those are operational controls, not
candidate model results.

| Requested arm       | Planned | Measured | Matched | Unavailable |
| ------------------- | ------: | -------: | ------: | ----------: |
| Opus medium         |       8 |        0 |       0 |           8 |
| Opus high           |       8 |        0 |       0 |           8 |
| Opus xhigh          |       8 |        0 |       0 |           8 |
| Sonnet high control |       4 |        0 |       0 |           4 |

First/final correctness, candidate regressions, repair outcomes, generation
elapsed time, tokens, quota and comparable cost are unmeasured for 28/28 cells.
Zero correct counts have denominator zero, not a 0% success rate. There were no
candidate sessions or subscription-proof probes because Rust preflight blocked
generation. Observed tools: Deno 2.9.9, Claude Code 2.1.354 and rustc 1.99.1.
The container digest is unavailable for the Rust preflight.

Cost estimates reuse the pinned repository pricing table and provider telemetry,
with its input/output/cache-write/cache-read assumptions. The record snapshots
those rates; they are estimates, not subscription cash savings. The repository
currently assigns Opus USD 4/20/5/0.20 per million tokens. The vendor's
[current pricing page](https://platform.claude.com/docs/en/about-claude/pricing)
is the external rate reference; no live rate reconciliation or priced result is
claimed here. In particular, absent usage is null cost, never free work.

Recommendation: inconclusive. Keep existing production effort and reviewer
settings. There is no correctness or resource evidence for choosing medium, high
or xhigh from this run. This is a single-host availability result with no fleet
archive and no observations from other hosts. Even a fully measured single
sample of these related synthetic tasks would have wide uncertainty.

## Reproduction

From the repository root, prove the existing Deno executor controls first:

```sh
timeout 90 deno task --cwd worker/deno test \
  ../../evals/retired_paths/retired_paths_test.ts < /dev/null
```

Then run the bounded comparison with already provisioned subscription
facilities:

```sh
timeout 1260 deno run --config worker/deno/deno.json --frozen \
  --allow-read --allow-write --allow-run --allow-env \
  evals/opus_effort/compare.ts /tmp/opus-effort.json < /dev/null
```

A second positional argument selects a recorded-replies directory outside the
checkout. Each assignment uses
`<directory>/<assignment SHA-256>/<prompt SHA-256>.json`. The assignment hash
covers UTF-8 `JSON.stringify([task, model, effort])`, with requested model and
effort; the prompt hash and reply's `promptSha256` must still agree. Each reply
retains independently observed `servedModel` and `servedEffort`. Missing replies
emit prompts inside that assignment directory and return; nothing polls. Flat
prompt-only replies are deliberately ignored by this comparison because they
cannot distinguish arms. The shared retired-path recorder retains its existing
flat layout for its other callers. Such records describe recorded generation,
not proven subscription billing. The output checkpoints the complete planned
matrix before candidate execution and after each cell. Routine regression tests
use recorded responses or injected process boundaries, without credentials or
live model calls:

```sh
timeout 60 deno task --cwd worker/deno test:unit \
  tests/opus_effort_test.ts tests/capability_security_eval_provider_test.ts \
  tests/retired_paths_fleet_6184_test.ts \
  tests/retired_paths_eval_5776_test.ts < /dev/null
```

Skipped/unmeasured: candidate generation and acceptance, live subscription
proof, observed effort, token/quota totals and cost comparison. Remaining risk:
this sample cannot establish the cheapest reliable effort or fleet-wide effects.
