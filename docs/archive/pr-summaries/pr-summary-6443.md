## Summary

Adds `worker/deno/tests/setup_repeat_run_6443_test.ts`, which runs the real
`setup.sh` and `setup.ps1` twice against a temporary host and fails when the
second run changes anything there. It runs in the required gate, so a port that
breaks a repeat run fails `quality.yml` on its own PR.

**The fix it needed:** the `config` step rewrote `.config.json` with its keys in
a different order on a repeat run. `buildOverridesOnly`
(`worker/deno/setup/config_setup.ts`) put the keys it does not handle first, so
`update_mode`, which the later `update-mode` step had appended, moved to the
front. It now keeps the order the file already has.

Closes #6443

## Spec

### Intent and Rationale

- Each step of setup is moving to Rust (#6240). The test sees only what the
  scripts do and imports no setup module, so it judges each port unchanged.
- Setup writes hooks into the checkout it runs from, so each case runs from a
  copy of this checkout's files, never from the checkout itself.

### Essential Design Decisions

- The suite is in `IN_GATE_SCRIPT_SUITES`, not with the other `setup.ps1`
  suites: the `integration tests` job is `continue-on-error`, so a failure there
  cannot fail `quality.yml`. It costs about 36s.
- The whole temporary host is compared (home, config, credentials, checkout with
  `.git`, temp directory), not a list of known files. Three directories
  PowerShell keeps for itself under `HOME` are left out; its startup profile
  changes on every start.
- The fixture wraps the real setup command and adds a last step that rewrites
  files, rather than patching a setup module, so it also survives the ports.
- Before the runs, the test caches the locked modules with
  `deno install --frozen`: both setup runs have their proxies on a closed port,
  and a CI shard can start with a partial Deno cache.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@cf9eb6103cfb,
  milestone/6240-setup-setup-sh-setup-ps1-setup-to-rust@4624fa6db338 — since
  2026-12-31T08:37:44Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `quality.yml` is named without a
  directory and is not a file at the root of main or
  milestone/6240-setup-setup-sh-setup-ps1-setup-to-rust, so it was not checked.
  Checked by hand: no commit has touched `.github/workflows/quality.yml` on
  either branch since then. Classification: **actionable**; the one overlapping
  commit (#6535) moved `run-mode` to the host program, which the test installs
  on its host.
- The `screenshot` step is opt-in and asks the npm registry for package ages, so
  it is left off; its port covers its repeat run.
- The `gh` stub answers only the login lookup, so the repository-side steps
  (labels, workflows, rulesets, settings, back-fill) warn and carry on. The
  prerequisite probe and the host program build are skipped by
  `VIBE_SKIP_PREREQ_CHECK`, so their repeat runs are not covered here.
- In the worker container `container_restart_program_6580_test.ts` fails with or
  without this change, because `vibecoder` sits beside `deno` there. It is
  tracked as #6603 and left alone.

## Evidence

Backend and test change only; no UI file is touched.

Before the fix, both scripts failed on the same single file:

```text
a setup step rewrote these on a repeat run:
changed config/.config.json: file 600 b7d9f4d0… -> file 600 d09dc3b0…
```

After it, all four cases pass. Issues cited as provenance in the diff:

- #6443: Test that a second setup run changes nothing on the host
- #6240: Move the logic in setup.sh into the Rust program

```mermaid
flowchart LR
    A["copy of the checkout<br/>temporary home, config, credentials"] --> B[run one]
    B --> C[snapshot: content and mode]
    C --> D[run two]
    D --> E[snapshot]
    E --> F{any difference?}
    F -->|none| G[pass]
    F -->|any| H["fail, naming each path"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — The second run leaves `.config.json`, the hooks and the credential
  directory byte-identical, for both scripts. — evidence:
  `worker/deno/tests/setup_repeat_run_6443_test.ts::setup.sh - a second run changes nothing on the host (Issue #6443)`
  and the `setup.ps1` case of the same name — reviewer: met
- **met** — The test fails when a step is changed to rewrite a file with
  different bytes on every run. A fixture shows it. — evidence:
  `worker/deno/tests/setup_repeat_run_6443_test.ts::setup.sh - a step that rewrites files on every run is reported (Issue #6443)`
  and the `setup.ps1` case, both driving the `CHURNING_SETUP` fixture —
  reviewer: met
- **met** — The test passes on the current tree. If a step rewrites a file
  today, fix that step in this PR and name the fix. — evidence:
  `buildOverridesOnly` in `worker/deno/setup/config_setup.ts` (the `config`
  step), covered by
  `worker/deno/tests/setup_config_preservation_test.ts::runConfigSetup - a repeat run leaves the file byte-identical (Issue #6443)`
  — reviewer: met
- **met** — `./quality.sh` passes. — evidence: full `./quality.sh` run on
  `4a1225c86`: `Result: PASSED (with skipped checks)`. Only
  `setup_repeat_run_6443_test.ts` has changed since; its four cases, format,
  lint and type check pass — reviewer: partial — reason: the reviewer could not
  run the gate; it was run here with `deno` in a directory of its own, as on a
  CI runner, because the container's own layout fails #6603 on the base branch
  too

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a doc's claim must match the head code: the test header said
  it copies "tracked files", but the copy also takes untracked files and leaves
  some trees out — evidence:
  `worker/deno/tests/setup_repeat_run_6443_test.ts:12` — reason: fixed in this
  diff
- **violation** — a "how" test, found by the pre-PR verifier after this review:
  the repeat-run case asserted that the `gh` stub had been called — evidence:
  `worker/deno/tests/setup_repeat_run_6443_test.ts:364` — reason: fixed in this
  diff; it now asserts the login setup stored
- **clean** — no key is dropped by the reordering; stub contracts; secrets and
  hidden paths; the test can fail (positive control on run one and the churning
  fixture); missing PowerShell fails loudly; private temp directories and a
  cleared environment; no GNU-only shell forms; no history assumed of a shallow
  checkout; placement in `IN_GATE_SCRIPT_SUITES` with a reason and cost;
  insertion points; Australian spelling

## Test Plan

- Added `worker/deno/tests/setup_repeat_run_6443_test.ts`, two cases per script:
  - a second run changes nothing. Positive controls: run one wrote the config,
    both credential files, the pre-commit hook and `.git/info/exclude`, and
    stored the login the `gh` stub answers with as `service_accounts` in
    `.config.json`. Both scripts' cases fail on that last control when the stub
    refuses the login lookup. Without PowerShell the `setup.ps1` cases fail;
    they do not skip.
  - a step that rewrites files on every run is reported: changed bytes, a
    mode-only change, an added file and a removed file, and nothing else.
- Added to `worker/deno/tests/setup_config_preservation_test.ts`: key order is
  kept, and a repeat config step leaves the file byte-identical after the
  update-mode and Copilot steps added their keys. Both failed before the fix and
  pass after it.
- Edited
  `worker/deno/tests/pwsh_suites_in_the_gate_test.ts::pwsh suites - the manifest names exactly those suites (Issue #1598)`:
  it expected the gate's PowerShell suites to be exactly the `run.ps1` ones.
  "The new test fails in `quality.yml`" makes that untrue, so it now expects
  those plus this one named suite. It still fails when any of them leaves the
  manifest or an unnamed one joins.
- With an empty Deno cache the `setup.sh` repeat-run case passed.
- `./quality.sh`: passed on `4a1225c86` with `deno` in its own directory, and
  not re-run in full after the later edit to `setup_repeat_run_6443_test.ts`;
  `config integration` and `checkov` were skipped. With the container's own
  layout the parallel tests reported 42119 passed and 1 failed (#6603).
- Not checked: macOS and Windows hosts, and interactive runs in a terminal.
