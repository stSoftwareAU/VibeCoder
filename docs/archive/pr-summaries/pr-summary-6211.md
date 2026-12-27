## Summary

Read the host in workflow git config keys without treating the final variable
name or assignment as part of its authority. Allowed GitHub helper/header key
hosts no longer produce a blocking network finding on their own; shell helper
values can still produce a blocking finding. Disallowed and unreadable hosts
still do. Proxy and curloptResolve settings remain fail closed; shell credential
helpers also undergo shell destination checks.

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

- Initial implementation added five tests in
  `worker/deno/tests/fleet_review_secret_scan_test.ts`:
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
  into the posted review. At the initial reviewed revision,
  `deno task test:unit tests/fleet_review_secret_scan_test.ts` passed: 261
  tests, zero failures. No existing assertions were removed or changed. Existing
  secret-read, scheme, nested-URL and review/gate coverage ran.
- Targeted `deno fmt`, `deno lint` and frozen `deno check` passed for the
  scanner and its test file; `git diff --check` passed.
- Initial implementation corpus: scanned complete new-file diffs with base and
  head implementations for all 16 tracked workflow YAML files (no tracked local
  action files), plus four YAML fixtures under
  `worker/deno/tests/fixtures/gate_skip_drift/` using workflow paths. All 20
  results were identical: 19 findings each, comprising 15 dotted file/property
  ambiguity holds and four unreadable-command holds. Reviewed these existing
  conservative holds; no git config key occurred. New false positives: zero; new
  false negatives observed: zero. This is a bounded comparison, not an
  exhaustive false-negative audit. The scanner test's synthetic key fixtures
  supply the changed cases; Markdown archives are not workflow/start-up input
  and were not scanned as workflows.
- Related rules checked: deterministic secret-exposure enforcement, host and
  shell-literal ambiguity, network targets, and Writing a gate over text in
  `CODING-STANDARDS.md`; security boundaries in `SECURITY.md` and
  `docs/THREAT-MODEL.md`. No second key-parsing rule was found. Applied the
  description to this diff's examples, tests and summary: slash/no-slash keys
  name the same host; ordinary targets retain URL semantics in each restatement.

- Initial implementation: `./quality.sh < /dev/null`: passed with skipped checks
  on the final attempt. Both full unit-test passes passed (parallel 6m10s,
  serial 3m49s), along with repository lint, type checks, formatting, Semgrep,
  gitleaks, Markdown lint and the other enabled stages. Config integration was
  skipped because its configuration was unavailable; Checkov was skipped because
  neither its executable nor its pinned container image was available.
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

## Review fixes

- PR #6222 review: config values are checked separately from the key URL. Both
  assignment and separate-value forms, URL-scoped and unscoped keys, slash
  spellings and case variants are covered. Proxy/curloptResolve values fail
  closed; `!` helpers reuse shell literal and network-target checks.
- An equals sign before the authority's last `@` remains user info, so both
  slash and no-slash keys retain the actual host.
- Added behavioural tests in
  `worker/deno/tests/fleet_review_secret_scan_test.ts`:
  `git config destination values remain fail closed` and
  `git config user info equals never hides the actual host`. Before the fix on
  the reviewed PR revision, the suite reported 261 passed and two failed,
  including `expected a finding ... got {"findings":[]}`. This is red on the
  reviewed PR, not a new base-branch reproduction claim.
- Branch outcomes: destination variables refuse; ordinary helper/header values
  remain silent; shell helpers with foreign destinations refuse and `!echo hi`
  remains silent; user-info equals retains the actual foreign host. These are
  exercised through `scanSecretExposure` in the same test file, along with the
  existing gate/post propagation coverage.
- Docs sweep: read the deterministic secret-exposure section of
  `.claude/skills/review-fleet-prs/SKILL.md` and searched README, operator docs
  and source for config-key/host descriptions. Updated the scanner's `hostsIn`
  doc comment and this summary; no conflicting operator wording found.

- Review-fix validation:
  `deno task test:unit tests/fleet_review_secret_scan_test.ts` from
  `worker/deno` passed (263 passed, zero failed). Targeted formatter, linter,
  frozen type check and `git diff --check` passed.
- Review-fix `./quality.sh < /dev/null` passed with skipped config integration
  and Checkov. Live downstream reviews were not rerun.

- Second PR #6222 review: three gaps closed. `hostsIn` now records each variable
  it removes, and `strippedConfigKeyProblem` judges the value from the row's own
  text, so a removal never clears a destination. Proxy and curloptResolve keys
  inside a quoted `run:` value, `sh -c "…"` or `$(…)` are refused, and so are
  shell helpers written there. A helper value that starts with `/` is judged as
  shell, as git runs it, and one that runs `ssh`, or defines a function around a
  foreign host, is refused; `/path/to/helper` and `!echo hi` stay silent. A
  section name with no variable
  (`--remove-section credential.https://github.com`) keeps its whole host.
- Tests added in `worker/deno/tests/fleet_review_secret_scan_test.ts`:
  `git config section names keep their whole allowed host`,
  `git config destinations stay refused inside quotes and substitutions` and
  `git config helper commands are judged as shell`. The file passes, and format,
  lint and type checks pass on both changed files.
- The full `./quality.sh` was not run for this fix; CI covers it.

## Merge verification

CI and independent fleet review remain pending.

## Not checked and remaining risk

Config integration and Checkov were skipped as described above. Live downstream
PR reviews were not rerun. Corpus false negatives beyond the reviewed inputs
were not assessed. Existing conservative corpus holds remain.

- Third PR #6222 review: two gaps closed. `helperValueProblem` applies the
  scan's interpreter and `/dev/tcp` rule to the helper command, so
  `!cat > /dev/tcp/…` and `!node -e "fetch(…)"` are refused again.
  `configValuesAfter` reads a quoted value the way the shell does: a backslash is
  literal in single quotes and removes one escape in double quotes, so common
  `printf` and `echo \"…\"` helpers stay silent. A helper command whose end or
  text is hidden (an unquoted escape, nested escapes, text joined on after the
  closing quote) still fails closed.
- Tests added in the same file:
  `git config helper escapes are read as the shell reads them` and
  `git config helper interpreter calls stay refused`. The full `./quality.sh`
  was not run for this fix either; CI covers it.

- Fourth PR #6222 review: one gap closed. Every helper value that
  `configValuesAfter` cannot read is refused, not only one that visibly starts
  with `!` or `/`, so `$'…'`, `$"…"` and `$X'…'` values are findings; an empty
  value, which resets the helper list, stays silent. A helper written as a
  program name is judged as shell when it holds a shell operator or an
  interpreter call, because git runs it through the shell. An allowed URL in the
  same helper no longer clears an interpreter call.
- Test added in the same file:
  `git config helper values the scan cannot read fail closed`. The full
  `./quality.sh` was not run for this fix; CI covers it.

- Fifth PR #6222 review: two gaps closed. A helper key with no value on a row
  that may not be a whole command line (a folded `run: >` line, a `run:` value
  that continues on a deeper row) is refused, because the value may be on the
  next row; an explicit empty value stays silent. The same reading now skips a
  redirection between the key and its value, and refuses an unquoted expansion
  there, which may be empty. `withoutClosers` replaces an unanchored regex with
  a backward walk, so a long hostile row is read in linear time.
- Tests added in the same file:
  `git config helper values away from their key stay refused` and
  `git config helper value reader stays linear on a hostile row`. The full
  `./quality.sh` was not run for this fix; CI covers it.

- Sixth PR #6222 review: one gap closed by making the check strict by default. A
  helper key passes only as `key=value`, or after a `git config` command whose
  words `gitConfigUse` knows, and then only with a value that is judged, an
  explicit empty value, or an option that reads or removes the key. Every other
  use is refused, including `GIT_CONFIG_KEY_0="…"`, a PowerShell backtick
  continuation, an array element and a key whose value is on another row.
- Test added in the same file:
  `git config helper keys with no value shown on the row stay refused`. The full
  `./quality.sh` was not run for this fix; CI covers it.

- Seventh PR #6222 review: the strict rule now also covers where the value is
  read. After a helper key with no `=`, the value must be a word of its own that
  starts with an ordinary character (or a quoted expansion) and ends the command.
  An operator, a closing parenthesis, a comment or an unquoted expansion right
  after the key counts as no value, so the row is refused.
- Rows added to
  `git config helper keys with no value shown on the row stay refused`: an array
  closed on the key's row and `xargs … git config`. The full `./quality.sh` was
  not run for this fix; CI covers it.
