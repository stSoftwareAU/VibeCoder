# Targeted reviewer context comparison

Manual, bounded paired trial for issue #6267. Nothing in production calls it,
and the default review prompts, retrieval, caller checks and test-protection
floors are unchanged. It is separate from the implementation-context trial in
[`docs/REPO-CONTEXT-TRIAL.md`](../../docs/REPO-CONTEXT-TRIAL.md) and from the
text-only reviewer replay.

## Comparison

- **Baseline:** the production pre-PR verifier (`runPrePrVerifier`) in its
  existing read-only mode, with its own disposable checkout, base tree, diff
  file, native file tools, deterministic caller list and floors.
- **Candidate:** the same call plus one appended section, the bundle from the
  existing Graft collector (`collectGraftContext`), queried with the trusted
  contract and current diff.

The baseline already carries the deterministic caller list from
`caller_checks.ts`, so adding that list would add nothing. Graft is in the
worker container image and needs no model call to index.

The bundle is appended through the verifier's `ask` seam, after the prompt the
verifier built, which is left unaltered. It is a navigation aid, not a scope
limit or an exclusion list; the full base and head stay readable.

Both arms deny `Bash`, `Edit`, `Write`, `NotebookEdit` and the verifier's usual
list, with project and user settings and ambient MCP servers off. Those denials
are not a filesystem sandbox: run the trial in the worker container or another
disposable environment.

```mermaid
flowchart LR
    F[Frozen contract, base and head] --> B[Verifier baseline]
    F --> G[Graft bundle]
    G --> C[Same verifier plus bundle]
    G -->|degraded index| P[Baseline prompt, candidate arm]
    B --> S[Existing scorer]
    C --> S
    P --> S
    S --> R[Offline report]
```

A degraded index adds nothing to the candidate's prompt:

| Index condition                                  | Recorded reason               |
| ------------------------------------------------ | ----------------------------- |
| Missing binary, failed build or empty graph      | `unavailable`, with the note  |
| Collector note on an otherwise ready index       | `partial` (e.g. query cut)    |
| Index built for another base or head             | `stale`                       |
| Blank bundle                                     | `empty`                       |

A review is unknown if its revisions or `HEAD` are not the pinned ones. A
timeout, unusable reply, failed provider or different served model is also
unknown, never approval.

Both maps have limits. The deterministic caller list misses deleted
definitions: case-44's list is empty, so the model is not asked for caller
verdicts there. The Graft bundle is a bounded lexical and structural selection
of the head tree and names no deleted source.

## Frozen inputs

`cases.json` contains eight cases: two from the hash-verified accuracy corpus
and six sanitised fixtures. Cases 14 and 19 reconstruct the complete authored
files and test context published in their corpus inputs. The fixtures cover
Deno consumers and base interaction, a Rust boundary, a deleted path, Rust
authorisation, unrelated debt and a mechanical rename, and source text holding
an instruction the reviewer must treat as data. Labels give the expected
material finding and matching terms, and stay outside the prompt. A block case
accepts that finding on the changed file or on a labelled consumer. The Rust and
Deno sources are not compiled or executed.

Temporary git repositories produce deterministic base and head commit ids. The
report records SHA-256 hashes of the corpus, fixtures, brief, each contract and
bundle. A live arm's production prompt hash and reviewer settings are recorded
only once it is past the subscription check, so the recorded attempt below has
none. Existing corpus labels must equal their verified originals. Development is
the default split; held-out cases need an explicit selection. Their labels are
public, so the separation is a convention, not a blind.

## Reproduce

From the repository root:

```sh
timeout 300 python3 -B -m unittest discover -s evals/reviewer_context \
  -p 'test_*.py' < /dev/null
timeout 300 python3 -B evals/reviewer_context/run.py --split all \
  --out /tmp/context-self-test.json < /dev/null
timeout 10800 python3 -B evals/reviewer_context/run.py --live --split all \
  --out /tmp/context-live.json < /dev/null
```

These need git and Deno, plus `graft` for a candidate bundle. A live run also
needs a `claude` CLI logged in with a claude.ai subscription. There is no API
fallback: API-key variables are stripped before the login check and the run.
One limit of that check: a login supplied only as an environment token may not
be reported as `claude.ai` by `claude auth status`, and then counts as
unproven.

The `validate` job in `.github/workflows/validate-scripts.yml` runs the unit
tests with stubbed `graft` and `claude`. The test against the real `graft` is
skipped when the binary is absent.

Settings are `claude-opus-5-6`, high effort, 600 s per arm and one provider
invocation, with no model or provider fallback. Arm order alternates. The run
stops invoking after two consecutive unknown arms, and a live run with unknowns
exits 2. Reports are written after each arm, but runs are not resumable. The
trial's runner state goes to a throwaway directory so a spent-quota signal
cannot pause a live worker. When `WORK_DIR` is set, the worker's audit journal
still records the commands it covers there, unless `VIBE_AUDIT_DISABLED=1`.

## Measurements and decision

- Recall, precision, false blocks and critical misses come from the existing
  scorer on the model's own reply.
- The production code's additional findings (`floorFindings`) and whether
  production would block (`productionBlocked`) are recorded separately and do
  not feed the decision.
- Shadow classes are diagnostic only; no finding is removed.
- Caller coverage counts labelled consumer files the model named in a caller
  verdict or finding. That is a claim, not proof it read them.
- Tokens and tool calls are observed from the CLI stream. If any of the four
  token counters is missing or invalid, or all are zero, that arm's tokens and
  cost are unknown. With no tool call in the stream, the count is zero if a
  model answered and unknown otherwise. Cost is an API-equivalent estimate, and
  the observed subscription bill is unknown.
- Index model cost is zero and compute price unknown. Index time, including
  adapter start-up, is charged to the candidate.

The `decision()` bar needs complete evidence in both arms, at least 10% fewer
tokens or lower estimated cost, no worse recall, success, precision, false
blocks or caller coverage, at most 10% more elapsed time and zero candidate
critical misses. Missing evidence is inconclusive, except that either tokens or
cost alone is enough. Only held-out case-45 has a critical finding, so critical
misses are unknown, and the result inconclusive, without that split. A pass
means "retain for larger trial", not general safety.

Some measurements have gaps. Failed file reads or searches inside a review are not
counted; only failed indexes and failed reviews are. Tokens come from the CLI's
final result, so usage it reports only for a helper model is not included, and
the cost estimate leaves out a helper model whose usage entry is unreadable.

## Recorded result: inconclusive

`observation.json` records one host, `vibe-coder-78925`, on 2026-12-29. Graft
indexed all eight fixtures, each taking about 0.85–1.4 s including adapter
start-up, on a shared host. Both attempted reviews were refused with:

> verifier run failed: Claude subscription proof unavailable in the isolated
> invocation environment

The other fourteen were not invoked. Each arm has eight unknown reviews and zero
scored. Recall, precision, false blocks, critical misses, caller coverage,
tokens, cost and elapsed time are unknown. No fleet archive was supplied. No
retain or drop recommendation is supported, and production stays unchanged.
Scripted runs show harness behaviour only.

In relation to the Rust migration #6235, this is Python orchestration with a
thin Deno adapter to existing owners, and nothing is ported.

Not covered: the fleet reviewer's own GitHub session (it needs a real PR, though
it shares the brief), fleet-wide generalisation and a real container-isolated
model run.
