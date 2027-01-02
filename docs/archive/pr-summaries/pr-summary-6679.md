## Summary

The test-protection scan misread Rust test files, so it sent back pull requests
that removed no assertion and could miss an assertion that was removed. Both
faults are fixed in `worker/deno/lib/test_protection_scan.ts`:

- For `.rs` paths, a `.expect(` method call is no longer counted as an
  assertion. It is error handling, like `.unwrap()`. `expect(` is unchanged for
  the other languages, and a free `expect(` call in Rust still counts.
- For `.rs` paths, `maskSource` reads `r"..."`, `r#"..."#` and the `br` and `cr`
  forms as one literal. It ends at a quote followed by the same number of `#`,
  across lines if needed.

Closes #6679

## Spec

### Intent and Rationale

- The fleet reviewer and the worker's pre-PR verifier both call `compareFile`
  with the file's path, so a fix in the shared scan reaches both with no change
  to either caller.

### Essential Design Decisions

- A Rust `'` now opens a literal only when it starts a char literal. The issue
  does not name this, but without it a lifetime such as `&'static str` read as
  an open quote and hid a raw string later on the same line.
- Accepted loss, as the issue states: removing an `.expect(` that was a test's
  only check is no longer flagged by the scan. The same goes for a type's own
  method named `expect`, such as `faults.expect(` in
  `container/vibecoder/src/callback_conformance.rs`. The loss is now listed with
  the scan's known limits in `CODING-STANDARDS.md` and its twin,
  `prompts/coding_guidelines/prompt.md`. The rest of that paragraph is
  re-wrapped with no words changed.
- Ordinary Rust strings that run over several lines are still misread. That is a
  different literal from the two the issue names, so it is filed as #6685.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@750cd5b06556 — since
  2027-01-02T09:38:31Z (issue opened). The worker's check was unverified, so it
  was repeated here through the GitHub API: no commit to `main` since then
  touches `worker/deno/lib/test_protection_scan.ts`,
  `worker/deno/lib/dummy_test_scan.ts` or `INTENT.md`. Classification:
  **actionable**.
- The private pull request in the issue's evidence was not available to this
  run, so its three files were not re-scanned.

## Evidence

No visual surface changes. The tests in
`worker/deno/tests/test_protection_scan_rust_6679_test.ts` cover the fix.

The scan was also run before and after the change over real files:

| Corpus                                                                                 | Before | After      |
| -------------------------------------------------------------------------------------- | ------ | ---------- |
| `assert` macros seen in this repository's 37 `.rs` files (728 by an independent count) | 699    | 703        |
| Files where the `assert` count is short                                                | 3      | 2          |
| Statements that are neither an `assert` macro nor a function                           | 36     | 10         |
| Test files in other languages read differently                                         | –      | 0 of 2,867 |

- The 25 macros still missed are in `container/vibecoder/src/log_dir.rs` (21)
  and `container/vibecoder/tests/run_mode_cli.rs` (4). Both hold ordinary
  strings that run over several lines (#6685).
- Of the 10 remaining other statements, 9 are look-alikes that this change does
  not address, such as calls to a Rust function named `describe`. Most of those
  were hidden inside an `.expect(` statement before. The tenth is a call to an
  assertion helper, `assert_present(`, and is read correctly.

Issues cited in the diff and this summary:

- #6679: Test-protection scan misreads Rust tests
- #6685: Test-protection scan misreads a Rust string that runs over several
  lines and absorbs the assertions below it
- #6603: `container_restart_program_6580_test` fails where vibecoder sits beside
  deno (the worker container)

## Test Plan

Added `worker/deno/tests/test_protection_scan_rust_6679_test.ts`. No existing
test was edited. Run against the unfixed scan, the tests for both faults failed,
and the lifetime test failed before its own fix. All 12 now pass. They cover:

- Removing an `.expect(` write, on one line or wrapped, loses nothing; removing
  an assertion with it is still reported.
- Changing a line below an assertion with a raw string loses nothing.
- Removing assertions below a raw string is reported, which is the issue's own
  example.
- Each raw string form, a raw identifier, and a raw string after a lifetime are
  read correctly, and char literals are still masked.
- Code inside a raw string is not read as code.
- Removing an `assert!`, a whole `#[test]` function, or a TypeScript
  `expect(x).toBe(1)` is still reported.
- Python raw strings are read as before, and very long hostile input gives the
  right result.
- `scanCheckoutTestProtection` over a real temporary git repository reports only
  the dropped assertion.

Branch outcomes: a raw literal opened, continued over a newline and closed; a
quote with too few `#` inside one; a `'` as a char literal and as a lifetime;
and `expect(` as a method and as a free call in Rust, and in TypeScript.

Results:

- The four existing suites for this scan and its callers: 218 passed, 0 failed.
- `./quality.sh`: **failed** on one test, and every other stage that ran passed.
  Of the unit tests run in parallel, 42,322 passed and one failed:
  `worker/deno/tests/container_restart_program_6580_test.ts`, "a recorder that
  cannot start the program fails loud and prints no interval". It fails the same
  way on an unmodified copy of `main` in this container, and #6603 tracks it.
- Not run: the 51 unit tests the gate runs after the parallel pass, the
  integration suites, and the config integration and checkov stages, which the
  gate skipped here.
