# Targeted reviewer context comparison

Manual, bounded retrieval trial for issue #6267. Production review prompts,
retrieval, caller checks and test-protection floors are unchanged. This trial is
separate from both the implementation-context trial in
`docs/REPO-CONTEXT-TRIAL.md` and the text-only reviewer replay.

## Comparison

The baseline renders the current shared review brief and offers ordinary literal
search and source reads over frozen base/head trees. The candidate adds
navigation from the existing `collectCallerChecks` function. It cannot exclude a
path from either tree. The model sees the same contract, diff, path manifest,
model, effort and budgets. Labels stay outside its prompt.

The subscription provider has no native tools. Python therefore mediates
explicit JSON read/search requests between isolated text invocations. This
measures this protocol, including the repeated context and process overhead; it
does **not** reproduce the native fleet reviewer's tool sessions. Neither arm
executes fixture code. A protocol result alone cannot justify deployment.

```mermaid
flowchart LR
    F[Frozen contract and base/head sources] --> B[Ordinary read/search]
    F --> M[Existing caller map]
    M --> C[Same read/search plus navigation]
    B --> S[Existing accuracy scorer]
    C --> S
    C -->|missing, partial, stale or exhausted| B
    S --> R[Offline evidence and conclusion]
```

`caller_checks.ts` recognises single-line JS/TS functions, arrows and some
methods, Rust `fn`, Python/Ruby `def`, Go `func` and shell definitions. It is an
indentation heuristic followed by word search, with at most 40 symbols searched,
15 symbols listed and 10 callers per symbol. It skips tests, docs, comments and
changed lines. Imports can remain as false caller hits in Rust. It cannot
establish language-wide coverage, resolve dynamic calls or recover deleted
definitions. The deleted-path fixture produces an empty map. A map with no
entries is reported as unsupported-or-empty; a capped map is partial. Every map
remains incomplete, including one with no warning notes.

Unavailable, partial, unsupported and mismatched base/head maps give the
candidate ordinary read/search without navigation entries. At the retrieval
budget, the harness supplies full sources as a read-only fallback and reserves
two final turns. The provider's prompt limit and total time budget still apply:
an oversized fallback or failed final invocation is unknown, never approval.
Coverage warnings remain in the artefact. Prompt fencing is an aid; containment
comes from the existing provider's empty directory, disabled tools, explicit
subscription proof and credential filtering. The Python protocol accepts only
reads and literal searches and never dispatches model text as a command.
A reply that is wholly one JSON code fence is unwrapped by the existing
`unwrapJsonFence` helper before those checks; broken JSON, surrounding prose and
other actions remain unknown.

## Frozen inputs

`cases.json` contains eight cases: two from the hash-verified accuracy corpus
and six sanitised fixtures. Cases 14 and 19 reconstruct the complete authored
files and test context published in their corpus inputs. The new fixtures cover
Deno consumers and base interaction, a Rust boundary, a deleted path, Rust
authorisation, unrelated debt and a mechanical rename, and source text
containing an instruction the reviewer must treat as data. Case labels give the
expected material finding and matching terms. A block case accepts that finding
on the changed file or on a labelled consumer, since the brief asks for a file
and line from the diff. The Rust and Deno sources are read, not compiled or
executed in this experiment.

Temporary git repositories produce deterministic base/head commit ids, also
recorded with the original corpus provenance. The artefact pins SHA-256 hashes
of the corpus, fixture collection, trusted requirements, brief and each initial
prompt. Existing corpus labels must equal their verified originals. Development
is the default; held-out cases require an explicit split selection. Their public
labels mean this separation is a convention, not a blind.

## Reproduce

From the repository root, using Python's standard library and the existing Deno
adapters (no new dependency):

```sh
timeout 90 python3 -B -m unittest discover -s evals/reviewer_context -p 'test_*.py' < /dev/null
timeout 90 python3 -B evals/reviewer_context/run.py --split all --out /tmp/context-self-test.json < /dev/null
timeout 2400 python3 -B evals/reviewer_context/run.py --live --split all --out /tmp/context-live.json < /dev/null
```

The `validate` job in `.github/workflows/validate-scripts.yml` runs the first
command's unit tests on each pull request, because the Deno runners do not
collect Python. They need git and Deno, and no credentials.

Without `--live`, replies restate labels and the result is explicitly a protocol
self-test. With `--live`, only the existing subscription provider is used; there
is no API fallback. Runs are sequential, checkpoint after each arm, and stop
invoking after two consecutive failed/unknown arms. A live run with unknown arms
exits 2. Fixed settings are `claude-opus-5-6`, high effort, six retrieval calls,
two final turns and 120 seconds total per arm. The provider's own retry stays
within the remaining arm budget. Re-running writes a fresh report; checkpoints
preserve evidence, not resumable model sessions. Settings pin the requested
model and effort; observed values remain whatever the shared provider reports,
including unknown effort.

`bridge.ts` imports the existing corpus loader, brief renderer, subscription
provider, caller mapper/gap checker and accuracy scorer. It also calls the
shadow observation id, classification and summary functions on returned
findings. Shadow classes are diagnostic: no finding is removed, and without
independent finding-level labels their precision/recall remain unknown. Caller
gaps are recorded separately, not used to change the production gate or the
accuracy labels. Test-protection checks retain their existing production path.

## Measurements and decision

The artefact keeps model replies, retrieval requests/results, all provider
attempts, failures, token counters and API-equivalent price estimates. Missing
usage or price is null. Observed subscription billing is unknown. Index model
cost is zero; compute price is unknown. Index time includes adapter startup and
is charged to the candidate's total elapsed time. Arm elapsed includes
authentication, retries, retrieval, fallback, prompt preparation and scoring.
Fixture construction is shared preparation, outside both arms.

Accuracy uses the existing scorer, with categories and splits kept separate:
material recall, security/regression cases, critical misses, precision and false
blocks. Its word matching and small sample have the same limits as the accuracy
replay; full replies need adjudication before citing model results. Caller
coverage here means **complete caller file source delivered at both revisions**,
including paged reads or fallback delivery. It does not prove the model
understood or inspected that source. Native semantic caller coverage remains
unmeasured.

Caller verdict gaps are a separate diagnostic. Both arms are asked for a
`callers` array and told which lines count as callers; only the candidate is
given the mapped locations, so the arms' gaps do not measure unaided discovery
equally. A gap is a mapped caller with no verdict, or one marked `regressed`. An
empty list on an empty map (cases 19, 14 and 44) checks nothing. A malformed
array is recorded as `callerError` with null gaps, and the review is still
scored. A verdict is the model's claim, not proof that it checked the caller.

The decision function requires complete comparable evidence, at least 10% fewer
tokens or lower estimated cost, no worse success, recall, precision, false
blocks or caller source access, at most 10% additional elapsed time and zero
critical misses. Missing evidence yields inconclusive. A passing small sample
means retain for a larger trial, never demonstrated general safety.

## Recorded result: inconclusive

`observation.json` records the single-host attempt on `vibe-coder-65511` at the
timestamp stored in that artefact on 2026-12-28. Both attempted arms failed
with:

> Claude subscription proof unavailable in the isolated invocation environment

The remaining arms were not invoked. Each arm has eight unknown reviews and zero
scored reviews. Recall, precision, false blocks, critical misses, caller
coverage, tokens, prices and successful-review elapsed time are unknown. The
observed failed-invocation and indexing durations are overhead measurements on a
shared, parallel host, not a speed comparison. No fleet archive was supplied;
there is no evidence from other hosts or a production review window.

That attempt predates two harness corrections: the labels for cases 42 to 45 now
also accept the changed file, and the protocol now asks for caller verdicts. Its
fixture and prompt hashes identify the earlier input. No review was scored, so
its inconclusive result is unaffected.

`self-test.json` records scripted paired reviews of the same eight fixtures. Its
five expected findings and three clean cases establish scorer/protocol behaviour
only. They are not model accuracy or savings evidence. The scripted replies
report no caller verdicts, so every mapped caller there is listed as a gap. The
initial bar cannot be evaluated. Leave production unchanged; the supported
conclusion is **inconclusive**, with a ready subscription command above for a
future run.

## Intent revalidation

The worker's initial check was unverified. GitHub commit APIs were queried since
2026-12-27T20:23:06Z for the fully qualified verifier path, shared brief and
implementation-context protocol and root INTENT.md, against main at
`500fc5266cd78fd31d96aaa18d93bb599999dcea`. The verifier history listed
`fd25e7efef9f44f9ee5c8885bce228e9810e9f31`
([PR 6285](https://github.com/stSoftwareAU/VibeCoder/pull/6285)); its patch and
PR were read. It strengthens model parity, recording and deterministic floors;
this trial changes none of them. The brief and INTENT history queries returned
no commits in that window, and the current root INTENT.md returned HTTP 404.
Issue #6267 remains actionable. The open Rust migration #6235 calls for Rust for
serious work and Python for scripts: this adds Python orchestration and a thin
adapter to existing Deno owners, rather than a second context engine.

Skipped/unverified: live model results, native fleet retrieval, semantic caller
coverage, subscription billing and fleet-wide generalisation. No deployment or
production change was made.
