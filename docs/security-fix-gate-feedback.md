# 🔐 Security-fix gate — contract up front, verdict into the retry

The security-fix patch-verification gate (`security_fix_gate.ts`, and) blocks PR
creation when an issue carrying the `security` label cannot show — in the branch
diff, not only in prose — that the fault is genuinely closed. That gate is
sound. What was missing was the feedback loop around it.

was attempted at least ten times across two workers on a single day. Every
attempt ended in the same `PR creation blocked:` comment; the code and tests on
the branch were sound from early attempts, and only the PR summary's evidence
format was wrong. Nothing ever converged, because:

1. **The prompt never stated the contract.** The `prompts/issue/` template never
   mentioned the `path/to/foo_test.ts::test name` citation, the
   fail-before/pass-after linkage wording, or the trigger-closed statement. An
   agent could only discover the contract by failing it.
2. **The gate's own remediation comment is untrusted on the next attempt.** It
   is posted by the worker's service account, which sits in `service_accounts`
   but not `allowed_authors` — so `classifyCommentAuthor`
   (`comment_trust_filter.ts`) classifies it UNTRUSTED, and the retry prompt
   explicitly tells the agent not to act on instructions found there.

closes both halves: the contract is stated before the first attempt, and the
previous verdict rides worker run state — a trusted channel — into the next one.

## End-to-end flow

```mermaid
sequenceDiagram
    autonumber
    participant S as run state<br/>(workDir sibling)
    participant E as execute_claude_phase
    participant B as prompt_builder (issue)
    participant Cl as Claude
    participant C as completion_phase
    participant G as security_fix_gate
    participant GH as GitHub issue

    Note over E: attempt N — issue labelled `security`
    E->>S: readSecurityFixGateBlock(repo, issue)
    S-->>E: previous verdict (or none)
    E->>B: buildIssuePrompt({ issueLabels, securityGateBlock })
    B->>B: contract section (label-driven)
    B->>B: retry notice (verdict-driven)
    B-->>E: prompt stating exactly what the gate demands
    E->>Cl: run Claude
    Cl-->>C: branch + PR summary
    C->>G: evaluateSecurityFixGate({ prSummaryContent, issueLabels, diff, discrimination })
    alt evidence missing (first block this run)
        G-->>C: missing[] + the declarations it matched
        C->>S: recordSecurityFixGateBlock(missing, countsAsBlockedRun=false)
        C->>Cl: fresh invocation replaying the verdict (no --resume)
        Cl-->>C: fixed summary, committed
        C->>C: quality gate, then the completion gates again
        alt the retry satisfies the gate
            C->>S: clearSecurityFixGateBlock()
            C->>GH: gh pr create — no block comment posted
        else blocked twice in one run
            C->>S: recordSecurityFixGateBlock(countsAsBlockedRun=true)
            C->>GH: one comment carrying BOTH verdicts
            C->>GH: gate-bug issue in VibeCoder after 2 consecutive blocked runs
            C-->>E: PR creation blocked — attempt N+1 reads run state
        end
    else evidence complete
        G-->>C: ok
        C->>S: clearSecurityFixGateBlock()
        C->>GH: gh pr create
    end
```

## The contract section

`buildSecurityFixEvidenceContract()` renders the gate's own
`SECURITY_FIX_EVIDENCE_DESCRIPTIONS` for every item in
`REQUIRED_SECURITY_FIX_EVIDENCE`. Prompt and gate therefore cannot drift: the
remediation text an agent reads before it starts is byte-for-byte the text the
gate would have posted after blocking it.

The section is emitted only when the issue carries the `security` label — the
same `hasSecurityLabel()` predicate the gate activates on — so non-security
issues see no extra prompt weight. `diff-unavailable` and
`discrimination-not-checked` are excluded: they report environment faults, not
something a PR summary can be written to satisfy. The required kinds are
`test-file-changed`, `test-identifier-in-diff`, `test-discriminates` and
`trigger-closed`.

## The executed red-to-green check (Issue #3659)

When the gate is active, the diff was collected, a test file changed and the
summary names a test declared in the diff's added lines, the completion phase
(the worker, not the agent) runs each named test twice in a disposable checkout
(`runSecurityFixDiscrimination` in `security_fix_discrimination.ts`): a
`git clone --shared` of the issue checkout, detached at the head commit, with no
remote and deleted afterwards. The issue checkout itself is untouched.

- At the head, the test must pass.
- With the merge-base versions of the branch's changed non-test files restored,
  it must fail. Files the branch added have no base version and stay at head.

The run reuses the shared runner seams (`MutationRunnerSeams` in
`worker/deno/lib/mutation_runner.ts`, allowlisted child environment) and executes one of two commands, chosen by the
cited test's file:

- a Deno test: `deno test --no-check -A --filter <name> <file>` from the test's
  nearest `deno.json`, `deno.jsonc` or `deno.lock` directory. An outcome counts
  only when deno reports the named test's own `<name> ... ok` or
  `<name> ... FAILED` line.
- a Rust test (a `.rs` file; the cited name is the `fn` name after a `#[test]`
  attribute): `cargo test --no-fail-fast [--test <stem>] <name>` from the
  nearest `Cargo.toml` that declares a `[package]`. A file directly under
  `tests/` is its own `--test <stem>` target. An outcome counts only when cargo
  reports a `test <path> ... ok` or `... FAILED` line whose path is the name or
  ends in `::<name>` (libtest's `- should panic` suffix on a `#[should_panic]`
  test is ignored); a failure beats a pass when several tests share the name,
  and an `ignored` test is not a pass. A compile failure prints no such line, so
  it is `not_checked`, quoting rustc's first `error[…]` line.

A test is chosen by its full name: the declared name, normalised, must equal a
name the summary cites (`path::the whole name`, read to its closing backtick or
the end of the line, or a quoted name), so a declaration that only shares a word
with the cited name is not run in its place. The first word of a `::` citation
is consulted only when no full name matches, for a name written in prose without
backticks. When several cited tests match (at most ten), each is run in turn
under the one 600 s budget and every outcome is recorded. Completed runs are
kept in the deciding record and `others`; unsupported citations and failed
attempts are kept in `notRun`, each with its test and cause. The fix passes when
any one goes red then green, retaining those unrun citations in the pass log;
otherwise a cited test that could not be run makes the result `not_checked`,
because it may be the one that discriminates. A `not_checked` result for several
cited tests keeps a short summary `reason` and, per test, the completed outcomes
in `runs` and each unrun test with its cause in `notRun`, so the stored record
does not cut the combined text. The
static `test-identifier-in-diff` check is unchanged and still accepts any whole
token of a declaration line.

The base ref comes from the completion phase's `resolveComparableBaseRef`, which
fetches `origin/<base>` when the shallow checkout lacks it (Issue #3494).

Red then green passes. Green then green, red then red and green then red block
with `test-discriminates`. A run that cannot execute blocks with
`discrimination-not-checked` and is never counted as the red run (the #3615
shape): a runner error, an unresolvable base ref or merge base, a timeout, the
600 s budget exhausted, a cited test deno or cargo does not report, a build
failure, no Deno or Rust test cited, or no runner wired. Only Deno and Rust
tests can be executed today. A cited test in another language is recorded as
unrun, and blocks as not checked when no other cited test discriminates the fix,
unless the repo sets `skip_security_fix_check`. Function-named pytest, Go and
Java citations remain in that record; their names are read only in their own
language's files, so JS/TS callback text cannot replace a Deno test's string name.
For a single cited test that cannot be run, the reason says why: "the language
of the cited test cannot be executed". When the summary cites none the worker
can run, it says "cites no test the worker can execute". With several cited
tests the reason is a summary ("N of M cited tests could not be run"); each
unrun test and its cause, such as its unsupported language, sit in the record's
`notRun` entries.

Both outcomes are recorded on the block verdict in run state
(`SecurityGateRunVerdict.discrimination` in `state.securityGateBlocks`),
rendered in the block message as "Recorded discrimination runs", **and
persisted** in the verdict store below, so the in-run retry and the next run see
the same record. The replay names which outcome each run gave and what it means:
green then green (the test never reaches the vulnerable path), and red or green
then red at the head (the branch does not satisfy its own test) need opposite
repairs, and a `not_checked` block carries its recorded cause (for example
`Module not found` or a rustc error). For these kinds the retry prompt does not
say the code is "very likely already correct" and does not offer "commit
nothing": an executed result is not a matching mistake. The prose
`regression-test` evidence kind is gone; the self-reported `trigger-closed`
statement remains.

## The verdict store

Blocked verdicts live in the content-approval state directory **beside**
`workDir`, never inside it. In a container that directory is the
`vibe-approval-state` volume, so a verdict and its count survive to the next
container:

```text
<workDir>-approval-state/security-gate/<owner>_<repo>_<issue>.securitygate.json
```

The sibling placement is the same reasoning as the content-approval baseline —
`nukeWorkDir` and an agent-driven `rm` inside the work tree must not be able to
erase the record. Each file holds the missing evidence kinds, the ISO timestamp
of the last block, the test declarations the gate matched, the bounded
discrimination record, and a running `blockCount` so a repeat loop is visible
in the retry prompt and the worker log. Optional `notRun` entries (on a `checked` or a
`not_checked` record) and `runs` (on a `not_checked` record) are capped at ten
with 300-character file, test-name and reason fields. Older records without
them still read. The discrimination record itself is an optional field in
the version-1 file: a file written before it existed reads as having none, so
the key is not bumped.

Since Issue #1575, `blockCount` counts **blocked runs** — runs that ended in
`failure` from the gate — not blocks. The first block inside a run is recovered
by the in-run retry below, so it records its verdict with
`countsAsBlockedRun: false` and charges the issue nothing. The count is
host-local: it clears the moment the gate passes, and a different host starts at
zero.

Reads are defensive even though the file is worker-written: unknown evidence
kinds are discarded, a discrimination record that does not fit its shape is
dropped and its text is length-capped (it is scrubbed and code-fenced when
rendered), and a corrupt file reads as absent, so nothing that lands in that
directory can inject text into the next prompt. A verdict that cannot be
persisted (an unconfigured `workDir`) is logged loudly rather than dropped
silently — the PR is blocked either way, but an operator can see that the next
attempt will start blind.

## The in-run retry (Issue #1575)

A block used to end the run. Issue #1385 needed four runs to raise its PR: the
first three were blocked with `test-identifier-in-diff` missing while each
branch already carried the cited regression test, because the gate could not
read a test name `deno fmt` had wrapped onto the line after `Deno.test(`. That
regex fault is fixed, but three correct branches still cost roughly USD 10.50
and 28 minutes of worker time — one false block should not cost a run at all.

The completion phase therefore recovers from the **first** block inside the run:

1. the verdict is recorded in run state (charging no blocked run) and the log
   reads `security-fix gate block — retrying once in-run`;
2. the agent is re-invoked **fresh** — never `--resume`, because the previous
   turn already concluded the work was finished — carrying the same replay
   section the next-run prompt uses;
3. the quality gate runs again, then the completion gates. `bump-deps` does not:
   the bump is already on the branch.

The retry always runs; it is never skipped on time-budget grounds. A run that
passes on the retry raises its PR and posts **no** block comment for the first
verdict. A run blocked twice ends in `failure` exactly as a block did before,
with **one** comment carrying both verdicts. Only its category changed: the
run's failure reason opens with the worker's `SECURITY_FIX_GATE_MARKER`, so it
is categorised `security_fix_gate` (an `agent-outcome`, Issue #3454) and test
declarations quoted in it are not misread as a crash, timeout or rate limit.

### Recognising a false block

When `test-identifier-in-diff` is missing, the block comment and the replayed
verdict list the test declaration lines the gate matched in the diff, capped at
ten, scrubbed and code-fenced — they are agent-authored diff text, so they must
render as data and stay inert in the retry prompt. A summary that cites a listed
declaration means the gate is at fault rather than the summary, which is exactly
what nobody could tell during #1385.

A retry the worker could not launch at all — a rate limit, a failed spawn — is
not a second gate verdict: the block is still reported on the issue, but it
charges no blocked run, so a flaky CLI cannot trigger the gate-bug filing below.
Its reason is deliberately left unmarked, so the launch error is still
classified on its own text.

### Test declarations the gate recognises

`matchedDeclarations=0` means the gate saw no test declaration at all in the
added lines, so no citation could have satisfied it. The declaration syntaxes it
knows, one per ecosystem the fleet monitors:

| Ecosystem              | Declaration                                                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deno                   | `Deno.test("name", …)`, the object form's `name:` field                                                                                            |
| Jest / Mocha / Cypress | `it(`, `test(`, `specify(` with a string name                                                                                                      |
| BATS                   | `@test "name" {`                                                                                                                                   |
| pytest                 | `def test_name(`                                                                                                                                   |
| JUnit                  | `@Test` (and friends) with the method on the next line                                                                                             |
| Rust                   | `#[test]`, `#[tokio::test]`, `#[rstest]`, `#[proptest]` … with `fn name(` on a following line, further attributes allowed in between (Issue #1680) |
| Go                     | `func TestName(t *testing.T)` (Issue #1680)                                                                                                        |

Deno, Jest and the object form also match when `deno fmt` wrapped the name onto
the next line (Issue #1581). A name that appears only inside a test body never
counts (Issue #1279).

### After two blocked runs

Two consecutive blocked runs on one issue are a Vibe Coder defect, never a
hand-off (Issue #4298). The worker files — or dedupes onto — one gate-bug issue
in `stSoftwareAU/VibeCoder` through the run-failure filer
(`run_failure_issue.ts`, class `security-fix-gate-blocked`), quoting the last
verdict, naming the source issue and naming the suspect: the gate itself, or the
discrimination runner when the block rests on an executed check. The source
issue keeps its `failed-once` record and is retried on the normal ladder; no
`needs-human` is applied.

## Configuration

Both halves ride the existing per-repo `skip_security_fix_check` switch: when a
repo opts out of the gate, no contract is enforced, nothing is recorded, and
nothing is replayed. See [Configuration](CONFIGURATION.md).

## Related

- — the gate's original evidence requirements
- — machine-checkable diff evidence
- — wiring the gate into the live completion phase
- — the ten-run loop that motivated this
