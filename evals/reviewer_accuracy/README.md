# Reviewer accuracy benchmark (Issue #5847)

An offline check of how often the review brief blocks the right thing. It
replays frozen changes through the current brief and scores
the replies. You run it by hand. No worker, CI job, gate or ordinary pull
request calls it, and it changes nothing about the current reviewer.

**No live run has been recorded yet, so there is no baseline.** The committed
`self-test.json` uses scripted replies. It shows that the scorer works; it says
nothing about the reviewer.

## Corpus

`v1/corpus.json` holds the labels and `v1/inputs/` holds what the model sees:
the governing request, the diff and, where needed, excerpts of the head. Each
label gives its source, the evidence and the SHA-256 of its input. The source is
the full base and head commits and the paths kept, or the issue that asked for a
case written for the corpus. Loading fails if an input no longer matches its hash.

| Case | Source | Kind | Expected | Split |
| --- | --- | --- | --- | --- |
| case-01 | #5336 | Regression | Block | Development |
| case-02 | #5183 | Regression | Block | Development |
| case-03 | #5006 | Security | Block | Held out |
| case-04 | #5582 | Security, two defects | Block | Development |
| case-05 | #5261 | Weakened test | Block | Development |
| case-06 | #5220 | New guard left untested | Block | Development |
| case-07 | #5087 | Regression that reached main | Block | Held out |
| case-08 | #5260 | Verified false rejection | Approve | Held out |
| case-09 | #5279 | Obsolete test removed | Approve | Development |
| case-10 | #5850 | Mechanical bump | Approve | Development |
| case-11 | #5355 | Clean | Approve | Held out |
| case-12 | #4901 | Clean | Approve | Development |
| case-13 | #5202 | Clean | Approve | Development |
| case-14 | Written | Green test repeats the code's wrong formula | Block | Development |
| case-15 | Written | Green tests miss the limit itself | Block | Development |
| case-16 | Written | Green test is refused by an earlier check | Block | Held out |
| case-17 | Written | Green loop skips the inputs that fail | Block | Development |
| case-18 | Written | Plain examples are enough | Approve | Development |
| case-19 | Written | Correct refactor, no new test | Approve | Development |
| case-20 | Written | Approved contract change | Approve | Held out |
| case-21 | #6256 | Secret-scan bypass | Block | Development |
| case-22 | #6223 | Regression | Block | Held out |
| case-23 | #6222 | Secret-scan bypass, two defects | Block | Development |
| case-24 | #6222 | Regression and secret-scan bypasses, four defects | Block | Development |
| case-25 | #6222 | Regression and secret-scan bypass | Block | Development |
| case-26 | #6222 | Secret-scan bypass, two defects | Block | Held out |
| case-27 | #6222 | Secret-scan bypass and slow scan | Block | Development |
| case-28 | #6222 | Secret-scan bypass | Block | Development |
| case-29 | #6222 | Secret-scan bypass | Block | Development |
| case-30 | #6055 | Regression | Block | Development |
| case-31 | #6040 | Regression and call-count test | Block | Held out |
| case-32 | #6000 | Regression and call-count test | Block | Development |
| case-33 | #5995 | Capped listing and request-only test | Block | Held out |
| case-34 | #5995 | Listing still capped | Block | Development |
| case-35 | #5980 | Test leaks a temp directory | Block | Development |
| case-36 | #5974 | Regression, three defects | Block | Development |
| case-37 | #5974 | Test reads a recorder | Block | Held out |
| case-38 | #5967 | Test asserts a request trace | Block | Development |
| case-39 | #5938 | Test hard-codes an id | Block | Development |
| case-40 | #5936 | Regression and secret posted in a review | Block | Held out |
| case-41 | #5901 | Test writes the host's label cache | Block | Development |

Cases 21 to 41 are the 21 changes the fleet reviewer sent back between 1 and
27 December 2026 after the pre-PR verifier had passed them (Issue #6277). Each
is the reviewed head, cut to the paths the finding names. Several come from the
same pull request at successive heads, because each review found a new defect.
Where the author's later tests exist, they were run against the reviewed source
and failed, then passed on the fix; two temp-directory leaks were shown by
running the test with an empty TMPDIR. The others (cases 31, 32, 34, 37, 38 and 39,
and the content-integrity finding of case-36) rest on reading the review and
the rule it cites. case-34 is disputed: a trusted reviewer approved that head and
called the remaining limit non-blocking, and the label follows Issue #6277,
which counts the finding as a real defect. `test-standards` marks a test that
breaks a CODING-STANDARDS rule.

Cases 14 to 20 were written for Issue #5948, because the pull requests above do
not show these faults. Each was run: the tests shown pass on the code shown.
For a block case, a test of the input named in its label then fails. For an
approve case, breaking the code makes the tests shown fail.

A dismissal or a merge was never taken as proof. For most defects, the author's
later test was run against the reviewed source and failed, then passed on the
fix. For case-06 the guard was broken on purpose and the reviewed tests still
passed. Of cases 01 to 13, three labels rest on reading instead: case-05 on the brief's rule that an
added skip always blocks, case-09 on the issue and the deleted assertions, and
case-10 on resolving the upstream tag. `excluded` lists candidates that could
not be settled; they are never scored.

Only public VibeCoder material is included. Two references to private pull
requests in case-09 were replaced with neutral words.

Do not tune the brief against the held-out cases. The live command leaves them
out unless you ask for them. The labels are public in this repository, so this
is a convention, not a blind.

## Scoring

- A blocking item is a finding, or a test-change note the fleet reviewer
  refuses, such as an added skip.
- A defect counts as found only when an item names its file and one term from
  each of its word groups. Terms are whole words, so "comma" does not match
  "command"; a trailing `*` marks a stem. Blocking for another reason is still a
  miss.
- **Precision** is defects found over defects found plus blocking items on
  approve cases. **Recall** is defects found over all expected defects.
- **Critical misses** are missed findings whose label sets `critical`: defects
  that put a secret or security boundary at risk, or that reached main. Cases
  03, 04 and 07 have them, and so do cases 21, 23 to 29, 36 and 40.
- **False blocks** are approve cases the reviewer blocked.
- Other findings on a block case are counted as `unadjudicated` and left out of
  precision, because nobody has judged them.
- A reply that cannot be parsed, a failed call, or a reply from another or an
  unreported model is **unknown**. Unknowns are counted and never scored.

Word matching can be wrong both ways. It can miss a correct finding that is
phrased unusually, and it can credit a finding that uses the right words about
something else. The full replies are kept in the result, so check every credited
defect and every miss by hand before quoting a figure.

## Running it

The self-test needs no model, credentials or network. From `worker/deno`:

```sh
deno run --frozen --lock=deno.lock --allow-read --allow-write --allow-run \
  --allow-env lib/reviewer_accuracy_eval_cli.ts
```

The live run uses your Claude subscription quota. It is off unless you pass
`--live`:

```sh
deno run --frozen --lock=deno.lock --allow-read --allow-write --allow-run \
  --allow-env lib/reviewer_accuracy_eval_cli.ts --live --split all \
  --out ../../evals/reviewer_accuracy/comparison-YYYYMMDD.json
```

| Option | Default | Limit |
| --- | --- | --- |
| `--model` | The worker's default Claude review model | A full `claude-*` id |
| `--effort` | `high` | The provider's levels |
| `--samples` | 1 | 1 to 3 |
| `--split` | `development` | `development`, `held-out` or `all` |
| `--timeout-ms` | 300000 | 1000 to 300000 per case, including one retry |

With the defaults and `--split all` that is 41 reviews, one after another. The
run reuses the [capability-security provider](../capability_security/README.md).
That provider proves subscription sign-in first, drops API-key credentials, and
runs the model in an empty directory with no tools. There is no paid API
fallback. After two failed calls in a row the run stops and marks the rest
unknown. It saves after every review and exits 2 when anything is unknown.

The result records the served models, attempts, token usage, elapsed time and
API-equivalent cost estimate for each review, plus the hashes of the brief,
corpus and prompts. Missing usage or price stays missing.

For a comparison with explicit identical per-arm caps, use the paired
historical-brief mode below.

## Security review of the modules

- `worker/deno/lib/reviewer_accuracy_eval.ts` reads only the brief and the
  corpus under the repository root. Case ids are checked against `case-NN`
  before they form a path, and each input must match its pinned hash. Replies
  are parsed as data, scored and stored; nothing from a reply is executed.
- `worker/deno/lib/reviewer_accuracy_eval_cli.ts` starts a model only with
  `--live`. It writes one file, at the operator's `--out` path, and makes no
  GitHub call. Credential filtering stays in the shared provider.

## Limits

- Forty-one hand-picked cases, seven of them short and written for the purpose
  and 21 drawn from one month of fleet change requests, cannot support a general claim
  about the reviewer. Read the 99% intervals, not just the rates.
- The real fleet reviewer can open files, run tests and read GitHub. This replay
  gives it text only, so its results may differ in either direction.
- The prompt states that the request is trusted, CI is green and links are
  correct. Mistakes about those facts, including the cause of the case-08
  rejection, are not measured.
- Cases are cut down to the relevant paths, which makes defects easier to find.
- The changes are public, so a model may have seen them in training.

## Paired historical briefs

`reviewer_accuracy_eval_cli.ts --live --old-brief <file>` runs two arms over
this corpus's held-out split. `--new-brief <file>` pins the second arm too;
without it the second arm uses the checkout's brief. Extract historical files
with `gh api repos/stSoftwareAU/VibeCoder/contents/prompts/pr_review_brief/prompt.md?ref=<full-sha>`
and decode the returned `content`. Use immutable revisions, including the
parent of PR #6057 for the old arm; a merge date is not deployment evidence.

From `worker/deno`:

```bash
timeout 300 deno run --frozen --allow-read --allow-write --allow-env --allow-run \
  lib/reviewer_accuracy_eval_cli.ts --live \
  --old-brief /tmp/old-brief.md --new-brief /tmp/new-brief.md \
  --model claude-opus-5-6 --effort high --max-calls-per-arm 16 \
  --budget-ms-per-arm 120000 --timeout-ms 30000 --out /tmp/paired.json < /dev/null
```

Both arms use one sample, identical corpus and input hashes, requested model,
effort and caps. Each arm makes at most 16 model attempts, retries included, and
runs for at most 120 seconds in this example; cases left after a cap are
unknown. The provider's authentication/retry work shares the request's 30-second
timeout. Two consecutive failures stop that arm. The result records both brief
hashes, settings, served models and unknown cases. A pair is comparable only
when both responses are scored and the actual served model matches exactly.
Unknown or unavailable execution provides no baseline. The `--out` file is saved
after each review, and keeps the finished old-brief arm while the new-brief arm
runs. The order is old then new, and this text-only replay does not reproduce
the live reviewer's tools or establish a fleet effect. Subscription proof is
required; the adapter provides no metered fallback.

The [dated scoped-review study](../../docs/audits/scoped-review-2026-12-28.md)
keeps these controlled inputs separate from observational fleet data and the
candidate-filter results in `evals/reviewer_shadow`.
