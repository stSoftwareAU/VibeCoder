# PR Summary — Issue #5964

## Summary

The fleet secret scan now judges each network command in a workflow row by its
own targets. Before, `scanWorkflowHunk` judged every URL on the row together, so
`curl "$TARGET" https://registry.npmjs.org/x` and
`echo https://registry.npmjs.org/x; curl "$T"` passed because the only URL the
scan could read was on a package host. An unreadable target now fails closed,
whatever other URLs the row names. Closes #5964.

## Spec

### Intent and Rationale

- The rule text says an unreadable target fails closed. The row-wide check broke
  that whenever an allowed URL appeared anywhere on the row: in another command,
  in a header value, or beside the real target.
- Each command is now judged by its own targets, read with shell quoting: every
  positional argument, plus the value of each option that names where the call
  goes (`--url`, a proxy, `--resolve`, `--connect-to`, a config or URL-list
  file, PowerShell `-Uri` and `-Proxy`). Each target must be an http(s) URL on a
  package or loopback host. The values of listed non-target options (`-o`, `-H`,
  `-d`, `--retry` and the like), redirections and a trailing `#` comment are not
  targets.

### Essential Design Decisions

- The per-command verdict only adds findings. The existing row-wide verdict
  (`urlBad`) still runs first and keeps its messages. A non-package or
  unreadable URL anywhere on the row still fires, and interpreter network APIs
  keep the row-wide rule (`judged ? urlBad ?? targetBad : null`).
- Unknown options fail closed. An option missing from the command's table is
  read as a switch, so a value after it becomes a positional target and fires. A
  command with no target at all also fires
  (`` `curl` names no target the
  scan can read ``). For example,
  `curl --version` on a row with an allowed URL now fires.
- The per-command reads stay linear on hostile rows. A new command starts at
  every `(`, backtick or `$(`, and its read can run to the end of the row. So
  `networkTargetsProblem` gives all the reads on one row a shared budget of four
  times the row's length, and `commandWords` never reads past it. A row that
  spends the budget fails closed:
  `` `curl` starts more nested commands on this row than the scan reads ``. The
  per-command check runs only when the row-wide verdict is null.
- A `\` line continuation followed only by blanks is a word break, not a target.
  `logicalRows` joins added rows only, so when the continuation row is unchanged
  context, the `\` stays at the end of the text. The unchanged continuation row
  is not judged, as with every other context row.
- Only a redirection whose operator is unquoted is dropped with its target.
  `">"`, `'<'` and `'2>'` are ordinary words, so they are positional targets, as
  the shell passes them. `2>"/dev/null"` and `> "$OUT"` are still redirections.
- `ShellCommand` gains `end`, the offset just after the command word.
  `shellCommandsIn` keeps the same words, names and arguments, so `gh secret`
  checks and `networkCommandOn` behave as before.
- One existing expectation is reversed. #5941 left
  `curl "$TARGET" https://registry.npmjs.org/x` and the `git+https` variant
  silent, with the comment "Unchanged from the base". This issue was filed from
  #5941's review and names that behaviour as the defect: "An unreadable target
  fails closed whatever other URLs the row names." Both rows now expect a
  finding.

### Undiscoverable Facts

- `Intent revalidation: review — reviewed main@074132c57d40 — since 2026-12-15T09:24:12Z (issue opened) — 1 overlapping, 0 cited by an owner, 0 delivered by this issue`.
  Classification: **actionable**. The one listed commit, `40477ea4e9c0` (#5941,
  merged 2026-12-15T23:43Z), added the base-pinning `expectSilent` described
  above. That commit pinned the base behaviour; it did not decide this issue's
  question.
- `curl` reads several URLs from one command line, and PowerShell binds
  `-Uri:value` as well as `-Uri value`. The option tables follow the curl, wget
  and PowerShell documentation, not observed runs.

## Evidence

This is a backend change to the deterministic fleet-review scan. There is no UI.

```mermaid
flowchart TD
    R[Added workflow row] --> U{Row-wide URL verdict<br/>urlBad}
    U -- set --> F[Finding]
    U -- null --> C{Each network command:<br/>own targets readable,<br/>http(s), package/loopback?}
    C -- no / none --> F
    C -- yes --> S[Silent]
```

- `worker/deno/lib/fleet_review_secret_scan.ts`: `commandWords` (a linear,
  quote-aware tokeniser bounded by a read limit), `continuesLine`, `targetsOf`
  with per-command option tables (`CURL_OPTIONS`, `WGET_OPTIONS`,
  `POWERSHELL_OPTIONS`, `NETCAT_OPTIONS`), `readableTarget`,
  `networkTargetProblem`, `networkTargetsProblem` with `TARGET_READ_BUDGET`, and
  `targetBad` in `scanWorkflowHunk`.
- Docs: `CODING-STANDARDS.md` and `.claude/skills/review-fleet-prs/SKILL.md`
  state the same rule, and both replace the old "Only a URL … is taken as such a
  call's target, as before" sentence with the per-command rule, in matching
  wording.
- Issue numbers this diff adds: #5964: Fleet secret scan: an allowed-host URL on
  a row clears a network command whose own target is unreadable. PR #5941 is
  cited only in the Spec, as the PR that left the old expectation.
- Rules checked for overlap: the outbound-network bullet in both docs. Its
  host-only sentence still holds: those tools fail closed whatever URLs the row
  names. No prompt under `prompts/` restates this scan's rule. I applied the
  rule to this PR's own diff: it adds no workflow rows, so there was nothing for
  it to flag.

## Test Plan

- `worker/deno/tests/fleet_review_secret_scan_test.ts`:
  - `a network command's own unreadable target fires whatever allowed URLs the
    row names (Issue #5964)`:
    covers another command's URL, a header value, `$(…)`, `${{ }}`, `--proxy`
    without a scheme, `--resolve`, `-K`, wget `-i`, PowerShell `-Uri $T`, and
    `nc`. It also asserts the target and option names in the message.
  - `a re-wrapped network command with an unreadable target fires (Issue
    #5964)`:
    a `run: |` block whose target is on a `\` continuation row.
  - `network commands with readable targets stay silent (Issue #5964)`:
    look-alikes. These are value options and short clusters (`-fsSLo`), headers,
    `wget -qO-`, redirections, `${{ runner.temp }}` in `-o`, a loopback
    `--proxy`, `--url`, a quoted `&` query, a trailing comment, PowerShell
    `-Uri`/`-Uri:`, and a re-wrapped silent block.
  - `a \`&\` inside a redirection does not end a network command (Issue
    #5964)`:`2>&1 "$T"` and `&>/dev/null "$T"`fire.`2>&1`,`>&2`,`&> f`and`2>&1
    && echo` stay silent.
  - `a wrapped network command whose continuation row is unchanged context
    stays silent (Issue #5964)`:
    only the first row of a `\`-wrapped package-host `curl` is added, and
    `-o pkg.tgz` is a context row.
  - `a quoted word shaped like a redirection is an argument, not a redirection
    (Issue #5964)`:
    `">"`, `'<'`, `'2>'` and `">>"` before `"$T"` fire for `curl` and `wget`.
    `2>"/dev/null"` and `> "$OUT"` stay silent.
  - Ten hostile-input rows in `HOSTILE` at N=50,000, each asserting output:
    - Runs of `$(`, `${{`, quotes, dashes, a short cluster, and a digit run.
    - Repeated `curl … -o $(`, `curl … -o (` and `` curl … -o ` `` commands,
      whose reads share the budget and fail closed with "starts more nested
      commands on this row than the scan reads".
    - Repeated `; curl … -o $(`, which the row-wide verdict already fails ("a
      host could not be read").
- Red before the fix, on the unchanged base lib: the unreadable-target,
  re-wrapped and redirection tests failed with
  `expected a finding at
  .github/workflows/ci.yml:2, got {"findings":[]}`, the
  re-wrapped test at line 3. Four hostile rows also failed (actual 0 findings,
  expected 1). The silent look-alikes passed on base, as guards should.
- Red before the verifier fixes, on the earlier head `c1a63063`:
  - The wrapped-continuation test failed with
    ``the target `\` of `curl` is not an http(s) URL``.
  - The quoted-redirection test failed with
    `expected a finding at
    .github/workflows/ci.yml:2, got {"findings":[]}`.
  - The repeated `curl -o $(`, `curl -o (` and `` curl -o ` `` rows at N=50,000
    each ran past a 45-second timeout. At this head, each runs in under 0.6
    seconds.
- Green after the fix: `deno test -A tests/fleet_review_secret_scan_test.ts`
  gave 165 passed, 0 failed. `deno fmt --check`, `deno lint` and `deno check`
  were clean on both files.
- Edited existing test,
  `a non-http URL on a package or loopback host never
  clears a network call whose own target is unreadable (PR #5941 review)`:
  - The old behaviour, a package-host URL clearing an unreadable `curl` target,
    is the defect this issue names. The issue says: "An unreadable target fails
    closed whatever other URLs the row names."
  - Its two `expectSilent` rows now `expectFinding`. The three non-http rows
    above them are unchanged and still assert `no literal host could be read`.
  - That a package-host URL target stays silent is now covered by
    `network
    commands with readable targets stay silent (Issue #5964)`.
- Corpus run (first on `de8314bc`, and re-run on this head after the verifier
  fixes with the same result) over every workflow-shaped file in the repository
  (16 `.github/workflows/*` files and 4 `worker/deno/tests/fixtures/**/ci.yml`
  files; 13 network-command rows), using `scanSecretExposure` on each file as an
  added file:
  - The base and head runs gave the same 3 outbound findings, all in
    `.github/workflows/validate-scripts.yml`: `curl … "$url"`, whose target
    really is unreadable.
  - The change added no false positives and removed no findings.
- Full gate: see the `./quality.sh` line below.

`./quality.sh` (run on `de8314bc`, before the verifier fixes; the worker re-runs
it on this head): passed. The deno tests, lint, type check and fmt passed, as
did semgrep, gitleaks and markdownlint. Two stages were skipped. Config
integration was skipped because this host has no `.config.json`. Checkov was
skipped because no `checkov` binary or image is present; the CI checkov job
still runs it. An earlier attempt was stopped at my 900-second `timeout` while
the unit-suite stage was still running; every stage before it had passed.


## PR #6018 review repair — 20 December 2026

The two remaining delimiter findings are corrected in
`worker/deno/lib/fleet_review_secret_scan.ts`. `groupEnd` consumes a nested
`$(` opener once, preserving the surrounding double-quote frame and the next
argument. `commandWords` records structural delimiters alongside decoded
words; `closingWord` uses that record, so quoted or escaped PowerShell braces
and parentheses cannot close or extend a value. PowerShell backtick escapes
preserve literal quotes and delimiters. The existing shared read budget stays.
No duplicated rule implementation was found; the changed helpers are private
to this scanner, and its existing per-command verdict is still the caller.

Two public `scanSecretExposure` regressions failed before the repair and pass
after it: `nested quoted substitutions keep the following target visible`
and `quoted PowerShell delimiters do not close or extend a value`. They cover
allowed targets staying silent, a following unreadable target firing, quoted
opening/closing braces and parentheses, escaped quotes, and both attached and
separate PowerShell option values. Existing tests, including the unclosed
value and hostile-input cases, retain their assertions.

Validation on the merged tree using the pinned Deno 2.9.9:
- Scanner suite: 176 passed, 0 failed.
- Formatting and lint on the two TypeScript files passed.
- The full `./quality.sh --sequential` run passed its early static checks,
  completeness checks, Mermaid and Markdown lint; config integration skipped
  because this worktree has no operator configuration. It then aborted when
  the local Semgrep startup probe exceeded its 10-second deadline. A separate
  `semgrep --version` completed with a longer deadline. The full local gate
  is therefore not claimed as passed; remaining checks require CI.

Provenance: #5964 — Fleet secret scan: an allowed-host URL on a row clears a
network command whose own target is unreadable. This repair responds to the
latest review of PR #6018. No new production network request or credential
access is introduced.
