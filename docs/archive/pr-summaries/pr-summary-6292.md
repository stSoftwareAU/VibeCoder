## Summary

In a private repository the Semgrep check VibeCoder provisions passed without
scanning. On a pull request `semgrep ci` runs `git fetch origin` for the head
commit; without the checkout token a private repository refuses it, and
`semgrep ci` then exits 0.

- **Template** (`worker/deno/lib/workflow_definitions.ts`): the `semgrep`
  checkout keeps its `contents: read` token, and the scan runs
  `semgrep ci --config p/default --no-suppress-errors`.
- **Audit and pre-PR gate**: `jobNeedsCheckoutCredentials` counts a `run:` that
  calls `semgrep ci` as needing the credential. Both use that function, so the
  audit stops reporting such a checkout and the gate stops refusing the repair.
- **`semgrep_token_drift_scanner.ts`**: the suggested fix shows the flag.
- **`.github/workflows/semgrep.yml`**: gains the flag. This repository is
  public, so its checkout stays without a token.
- **Wording**: the issue and workflow-setup prompts, the audit manual,
  `docs/EXTENDING.md` and `DESIGN-PRINCIPLES.md` name `semgrep ci`.

Closes #6292

## Spec

### Intent and Rationale

- The scan needs the fetch, so the token has to stay; the flag makes any other
  scan error fail the check as well, instead of passing as green.

### Essential Design Decisions

- `runsSemgrepCi` in the new `worker/deno/lib/semgrep_ci_command.ts` is the one
  owner of "does this script call `semgrep ci`". The credential scanner and the
  token-drift scanner both call it, replacing the drift scanner's own regex. It
  reads commands through `shellCommands`, so a shell comment, or `semgrep` and
  `ci/…` on separate lines, no longer counts in either scanner.
- Trade-off, as the issue accepts: a read-only token is on disk while the
  digest-pinned Semgrep image runs.
- An unusual print such as `then echo "semgrep ci"` still counts as a call. The
  scanner prefers a missed finding to advice that turns a scan off.
- `prompts/workflow_setup/prompt.md` restates the same rule, so it changed too,
  although the issue names only `prompts/issue/prompt.md`.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@ca013238fe13 — since
  2026-12-28T02:45:40Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. `43369e10492d` and
  `b9f181ea3d99` change other parts of `docs/GITHUB-ACTIONS-AUDIT-SCAN.md`. The
  VibeCoder files the record left unchecked have no commits on `main` since the
  issue opened (checked with `gh api`), and there is no `INTENT.md`.
- Repositories already provisioned from the old template need the same edit in
  their own PRs; the issue puts that out of scope.

## Evidence

No UI change. The defect was observed with the real `semgrep` 1.190.0 (the
version CI pins) in a throwaway clone with a `pull_request` event and a local
rule file:

| `origin`    | Flag                   | Result                                                             |
| ----------- | ---------------------- | ------------------------------------------------------------------ |
| reachable   | `--no-suppress-errors` | scanned, 1 blocking finding, exit 1                                |
| unreachable | none                   | `Failed to run 'git fetch origin --force --depth=1 …'`, **exit 0** |
| unreachable | `--no-suppress-errors` | same failure, exit 2                                               |

An unreachable path stood in for a private repository's refusal; no private
repository's CI was run or its logs read.

```mermaid
flowchart LR
    A[semgrep ci on a pull request] --> B[git fetch origin head]
    B -->|token kept| C[scan runs]
    B -->|token stripped, private repo| D[fetch refused]
    D -->|before| E[exit 0, green check]
    D -->|--no-suppress-errors| F[check fails]
```

- #6292: Semgrep template and persist-credentials audit strip the checkout token
  semgrep ci needs, so private repos get a green check that scans nothing (six
  private fleet repos)
- Related existing rules checked: the `checkout-persist-credentials` rule in
  `prompts/issue/prompt.md` and its restatement in
  `prompts/workflow_setup/prompt.md`. Applied to this diff: the template keeps
  the token and says why in a comment; `semgrep.yml` keeps
  `persist-credentials: false`. Nothing breached it.

## Test Plan

Against the unfixed code the new and changed cases in the five test files that
could load gave 10 failures; `semgrep_ci_command_test.ts` could not load, as its
module did not exist. All pass with the fix.

- `worker/deno/tests/semgrep_ci_command_test.ts` (new): calls that count
  (continuation, `run: |` body, wrapper, path, subshell, `bash -c`) and
  look-alikes that do not (`semgrep scan`, comments, `echo`, `ci/rules`,
  `pip install semgrep` followed by `ci/build.sh`), plus one long hostile input.
- `worker/deno/tests/checkout_persist_credentials_scanner_test.ts`: a
  `semgrep ci` job with a persisting checkout is not flagged; the same job with
  `semgrep scan` is; a separate test job in the same file still is.
- `worker/deno/tests/changed_workflow_gate_test.ts`: giving `semgrep ci` its
  token back passes the pre-PR gate; the same edit with `semgrep scan` is
  refused with `BP-PERSIST-CREDS-`.
- `worker/deno/tests/semgrep_checkout_credential_6292_test.ts` (new): the
  template keeps the credential, grants only `contents: read`, passes the flag
  and yields no finding from `WORKFLOW_FILE_CHECKS`; with `semgrep scan` instead
  it is reported.
- `worker/deno/tests/semgrep_token_drift_scanner_test.ts`: the suggested fix
  shows the flag; a commented-out `semgrep ci` is not drift.
- `worker/deno/tests/semgrep_token_config_4341_test.ts` (edited expectation):
  `SCAN_RUN` gains the flag. The issue asks for it: "That expected value changes
  to include the flag. Its token assertions stay." Every token, environment and
  secrets assertion remains, and a new case checks that the template and
  `semgrep.yml` are refused once the flag is removed.
- Corpus run over this repository's 17 workflows and the 17 catalogue templates
  (163 `run:` steps): the matcher reports only `semgrep.yml` and the `semgrep`
  template, both correct, so no false positives and no false negatives. Both
  affected checks give no findings.
- `docs/audits/lib-sweep-coverage/top-up-6292.json` registers the new module, as
  `worker/deno/tests/lib_sweep_coverage_test.ts` requires.
- `./quality.sh`: passed on the final code. The `config integration` and
  `checkov` stages were skipped by the gate itself.
