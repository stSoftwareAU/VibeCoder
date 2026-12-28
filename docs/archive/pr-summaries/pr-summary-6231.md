## Summary

Copy the process-guard fixture's Bash binary in a bounded child process before
executing it directly. Run the git guard's generated test shim through Bash.
Both changes avoid executing files whose write descriptors parallel test forks
may have inherited. Closes #6231.

## Spec

### Intent and Rationale

- Keep the existing behavioural fixtures while removing the inherited writer
  race documented in `worker/deno/lib/executable_script.ts`. No sleeps or
  retries were added.

### Essential Design Decisions

- The unusual executable filename and direct execution remain necessary to
  exercise process-name parsing. Await successful `/bin/cp` completion through
  `commandOutputWithTimeout` with a 10-second bound before chmod and spawn.
- The git shim uses its declared `/bin/bash` interpreter, following the existing
  gh shim test. Arguments, environment, working directory, stdin and output
  handling retain their contracts. Production code is unchanged.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@7234a230d2d2 — since
  2026-12-27T01:33:48Z (issue opened) — NOT verified: `Deno.copyFile` is named
  without a directory and is not a file at the root of main, so it was not
  checked
- Classification: actionable. Completed the GitHub commits-API checks for both
  affected fixtures, `executable_script.ts`, `gh_guard_shim.ts`,
  `gh_guard_shim_test.ts` and root `INTENT.md`. The only overlapping commit was
  `f0c800a135f90151a971fd1d9542fcd5a0187a3b` (PR #6252), which fixed the gh shim
  fixture; its API diff and PR were read and that fix is preserved. Current
  main's root `INTENT.md` returned HTTP 404 and had no commits in the window.
- Baseline targeted validation passed 27 tests. The reported
  `Text file busy (os error 26)` did not reproduce; no failing regression run is
  claimed. Graft tools were absent from the session catalogue.

## Evidence

- Test-fixture change only, with no visual surface changes.
- #6231: Process-guard fixture intermittently fails to spawn copied bash with
  Text file busy.
- `worker/deno/tests/spawn_free_memory_guard_6103_test.ts` exercises real
  process listing and start-time reads;
  `worker/deno/tests/git_guard_shim_test.ts` exercises real generated shims and
  their observable outcomes.
- Read the memory-guard section of `docs/TROUBLESHOOTING.md` and the writer-race
  explanation in `worker/deno/lib/executable_script.ts`. Their descriptions
  remain accurate. Documentation searches found historical fixture references;
  this summary records the new setup without rewriting historical results.

```mermaid
flowchart LR
    A[Bounded cp child] --> B[Await successful exit]
    B --> C[chmod copied binary]
    C --> D[Execute unusual filename directly]
```

## Test Plan

- Modified `worker/deno/tests/spawn_free_memory_guard_6103_test.ts` setup only.
  Preserved assertions for the unusual process name, parent PID, positive RSS,
  elapsed-time format, Linux start token, parity with `getStartTime`, absence
  after termination and empty diagnostic log. No old behaviour assertion or
  expectation was removed or weakened; added a copy-success assertion.
- Modified `worker/deno/tests/git_guard_shim_test.ts::runShim` launch only.
  Existing assertions remain intact, including allowed messages, secret
  redaction and stdin handling. No new source-inspection test was added.
  Launching through Bash no longer proves that the installed `git` shim is
  executable, so the message-spelling tests now assert its mode as installed.
- From `worker/deno`,
  `deno task test:unit tests/spawn_free_memory_guard_6103_test.ts tests/git_guard_shim_test.ts tests/gh_guard_shim_test.ts`:
  passed, 78 tests, 0 failures.
- `deno task test:unit --parallel-only`: passed, 41,190 tests (124 steps), 0
  failures, 8 existing ignored tests. No ETXTBSY failure observed.
- Targeted `deno fmt --check`, `deno lint`, `deno check --frozen`, and
  `git diff --check`: passed. Commands used time bounds and checks ran with
  stdin redirected from `/dev/null`.
- `timeout 1200 ./quality.sh < /dev/null`: passed with skipped checks. Deno
  tests, lint, type checks, formatting, completeness, Markdown lint, Mermaid,
  Semgrep and gitleaks passed. Config integration and Checkov were skipped by
  the gate.
- `deno task pr-summary-check --base origin/main --issue-body-file /tmp/issue-6231-body.md --labels work-on ../../docs/archive/pr-summaries/pr-summary-6231.md`:
  passed with zero blocked and zero unchecked gates. Closure, independent-review
  and reproduction gates were not applicable to this issue's headings/labels.

## Merge verification

CI and merge review remain pending.

## Limitations

The intermittent race was not reproduced. macOS, config integration and Checkov
were not checked. CI and merge review remain pending. Push was not assigned.
