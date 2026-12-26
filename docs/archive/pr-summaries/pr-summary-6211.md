## Summary

Read the host in workflow git config keys without treating the final variable
name or assignment as part of its authority. Allowed GitHub keys no longer
produce a blocking network finding; disallowed and unreadable hosts still do.

Closes #6211.

## Spec

### Intent and Rationale

- `hostsIn` recognises word-delimited `credential.<url>.<name>` and
  `http.<url>.<name>` keys on workflow rows. Separating the variable fixes the
  reported false finding without changing the host allowlist.

### Essential Design Decisions

- Key handling is enabled by workflow scanning; `readableTarget` retains
  ordinary URL parsing. Other URL schemes, nested URL scanning and the backslash
  guard retain their existing checks.
- Variable names follow git's letter-first, alphanumeric-or-hyphen form.
  Slash-separated keys already end the authority before the variable; an
  assignment value containing a slash does not change the key's host.
- Secret-read rules, credential staging, audit advice and downstream workflows
  remain outside this change. All requested implementation work is doable here.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@ccc7509c94aa — since
  2026-12-26T12:38:23Z (issue opened) — NOT verified: `evil.example` is named
  without a directory and is not a file at the root of main, so it was not
  checked; `github.com` is named without a directory and is not a file at the
  root of main, so it was not checked; `github.com.helper` is named without a
  directory and is not a file at the root of main, so it was not checked;
  `post.ts` is named without a directory and is not a file at the root of main,
  so it was not checked
- Classification: actionable. Explicit GitHub commit queries since issue
  creation returned no commits on main for the scanner,
  `gh_credential_stage.ts`, `.claude/skills/review-fleet-prs/post.ts`, its
  `scripts/post.ts`, `worker/deno/lib/fleet_review_post.ts` or `INTENT.md`. No
  root `INTENT.md` is tracked. Initial branch and origin/main both pointed to
  `ccc7509c94aa`.
- Real git `--get-urlmatch` commands with isolated configuration selected
  `credential.helper fixture-helper` for both GitHub key spellings and
  `http.extraheader fixture-header` for the header key.

## Evidence

- Backend scanner change; no visual surface changed.
- #6211: Fleet secret scan reads a git config key as a host:
  `credential.https://github.com.helper` is refused as unreadable, so PRs that
  remove an encoded secret are sent back (NEAT-AI#4419, #4420).
- `worker/deno/tests/fleet_review_secret_scan_test.ts` exercises
  `scanSecretExposure`, the gate's ready entry and `reviewForPost`. The actual
  posting implementation in `.claude/skills/review-fleet-prs/scripts/post.ts`
  applies the scan through `applyDummyTestScan`; the parent `post.ts` is a shim.

## Test Plan

- Added five tests in `worker/deno/tests/fleet_review_secret_scan_test.ts`:
  `git config URL keys separate the variable from the host` covers the four
  reported forms, plain push, quoted keys, slash-containing assignment values
  and multiline run blocks;
  `git config URL keys retain disallowed and
  unreadable host reasons` checks
  both key sections, slash spellings, quoting, assignments and malformed hosts.
- `git config look-alikes keep ordinary URL hosts and nested URLs` protects
  ordinary URL suffixes and nested disallowed URLs.
  `git config key matchers
  handle hostile suffixes and boundaries` covers each
  new matcher with long accepted/rejected inputs, key case, network-target
  parsing and backslashes.
  `git config host correction reaches gate and posted review` checks allowed and
  disallowed keys through both production callers.
- Observed red against unchanged base production code: 257 passed, three failed,
  including the exact `a host could not be read` false finding and propagation
  into the posted review. After implementation and the final additions,
  `deno task test:unit tests/fleet_review_secret_scan_test.ts` passed: 261
  tests, zero failures. No existing assertions were removed or changed. Existing
  secret-read, scheme, nested-URL and review/gate coverage ran.
- Targeted `deno fmt`, `deno lint` and frozen `deno check` passed for the
  scanner and its test file; `git diff --check` passed.
- Corpus: scanned complete new-file diffs with base and head implementations for
  all 16 tracked workflow YAML files (no tracked local action files), plus four
  YAML fixtures under `worker/deno/tests/fixtures/gate_skip_drift/` using
  workflow paths. All 20 results were identical: 19 findings each, comprising 15
  dotted file/property ambiguity holds and four unreadable-command holds.
  Reviewed these existing conservative holds; no git config key occurred. New
  false positives: zero; new false negatives observed: zero. This is a bounded
  comparison, not an exhaustive false-negative audit. The scanner test's
  synthetic key fixtures supply the changed cases; Markdown archives are not
  workflow/start-up input and were not scanned as workflows.
- Related rules checked: deterministic secret-exposure enforcement, host and
  shell-literal ambiguity, network targets, and Writing a gate over text in
  `CODING-STANDARDS.md`; security boundaries in `SECURITY.md` and
  `docs/THREAT-MODEL.md`. No second key-parsing rule was found. Applied the
  description to this diff's examples, tests and summary: slash/no-slash keys
  name the same host; ordinary targets retain URL semantics in each restatement.

- `./quality.sh < /dev/null`: passed with skipped checks on the final attempt.
  Both full unit-test passes passed (parallel 6m10s, serial 3m49s), along with
  repository lint, type checks, formatting, Semgrep, gitleaks, Markdown lint and
  the other enabled stages. Config integration was skipped because its
  configuration was unavailable; Checkov was skipped because neither its
  executable nor its pinned container image was available.
- Earlier gate attempts: the 180-second command bound expired during tests; the
  next run passed both test suites but failed the timing-budget audit on
  unchanged `worker/deno/tests/clean_back_sync_test.ts` (1.58s versus 1.00s).
  Its isolated run passed in 90ms. The final gate passed without altering that
  test, its production code or timing limits.
- `deno task pr-summary-check --base main --issue-body-file /tmp/6211-body.md
  --labels top-priority ../../docs/archive/pr-summaries/pr-summary-6211.md`:
  passed with zero blocked gates and zero not checked. The issue has no
  acceptance-criteria heading or bug label, so the conditional review and
  reproduction blocks were not applicable.

## Merge verification

CI and independent fleet review remain pending.

## Not checked and remaining risk

Config integration and Checkov were skipped as described above. Live downstream
PR reviews were not rerun. Corpus false negatives beyond the reviewed inputs
were not assessed. Existing conservative corpus holds remain.
