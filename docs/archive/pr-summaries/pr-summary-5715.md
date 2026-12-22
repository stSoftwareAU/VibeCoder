# PR Summary — Issue #5715

## Summary

The "`shellcheck`" failures were never ShellCheck findings. In every
babysitter-pushed failing run, the `Run ShellCheck` step passed. The step that
failed was `Run script tests` in the same job, with
`./scripts/run-script-tests.sh: line 36: …/scripts/test-research-once.sh:
Permission denied`.
Each babysitter commit had changed the scripts it edited from mode `100755` to
`100644`. The agent's edit tool replaces a file at the default mode, and the
host stages with `core.filemode = true`, so that mode was committed.
`validateAndCommit` (`worker/deno/commands/fleet_pr_babysitter.ts`) now restores
the executable bit, before it commits, on each file whose content the repair
changed and whose mode dropped from `100755` to `100644` against the commit
baseline. Closes #5715.

## Spec

### Intent and Rationale

- Close the path that let the babysitter publish heads CI rejects. That path is
  the host commit, not a skipped ShellCheck run. The tree gate already runs the
  repository's own ShellCheck step: `shellcheckDelegations` returns this repo's
  `git ls-files -z '*.sh' | xargs -0 --no-run-if-empty shellcheck -x
  --severity=style`
  step as a delegation, which `runAffectedShellcheckChecks` runs as CI does
  whenever a `.sh` file changes (probed in this run against the real workflow).
- Fixing the mode at the commit removes the fault for every CI step that runs a
  script directly, not only this repository's test runner.

### Essential Design Decisions

- A file's bit is restored only when its content changed too. An edit tool drops
  the mode only when it rewrites a file, so a deliberate `chmod -x` with no edit
  is committed as the repair made it. A new file is never guessed executable.
- The comparison uses the commit's own baseline (`checkBaseline`). That is the
  merged tree when the base was merged in cleanly, so a mode the base itself
  dropped is kept. After a conflicted base merge the baseline is `HEAD`, while
  the index already holds the base's changes. So while `MERGE_HEAD` exists, a
  path that is `100755` at the merge base and `100644` at `MERGE_HEAD` is not
  restored (`pathsTheMergingBaseMadeNonExecutable`): the base dropped that bit,
  not the repair.
- The working-tree file is `chmod`ed and re-staged instead of only being changed
  in the index, so the tree stays clean after the commit. A path that is not a
  regular file, or a malformed `git diff --raw` record, throws rather than being
  skipped.
- The tree gate still does not run the `Run script tests` step itself. Running
  arbitrary non-ShellCheck workflow steps would be a wider change than this
  issue, and the cause it surfaced is fixed at its source.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@76c4706c4046 — since
  2026-12-01T17:42:52Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The repository is private. Its `shellcheck` job has `Check bash syntax`,
  `Install pinned ShellCheck`, `Run ShellCheck` and `Run script tests` steps.
  The step conclusions and logs of the babysitter-pushed failing runs, and the
  tree modes before and after each `Fix PR #N quality issues` commit, were read
  through `gh api` in this run.
- Shift-left took the tool name from the job name, because the failing step's
  name names no tool. That is how this issue came to be labelled `shellcheck`.
  Filed as #6092: Shift-left names the job's tool for a failing step that does
  not run it.

## Evidence

Purely backend/CLI change: no UI files touched.

```mermaid
flowchart LR
    A[Agent edits scripts/test-x.sh<br/>new file, mode 0644] --> B[git add -A<br/>core.filemode = true]
    B --> C{content changed,<br/>100755 to 100644<br/>vs checkBaseline, and not<br/>dropped by MERGE_HEAD?}
    C -- yes --> D[chmod +x, git add]
    C -- no --> E[left as staged]
    D --> F[git diff --cached --check, commit]
    E --> F
```

Issue numbers cited as provenance:

- #5715: Shift left: fleet PRs keep failing CI on `shellcheck` that a local gate
  could catch
- #6092: Shift-left names the job's tool for a failing step that does not run it

## Test Plan

- `worker/deno/tests/babysitter_exec_bit_5715_test.ts` (new; real git
  repositories, calls `validateAndCommit` and `mergeBaseForRepair`):
  - `an edited script whose executable bit the edit dropped is committed executable (Issue #5715)`
    was observed failing on the unfixed code (`100644` vs `100755`). It passes
    after the fix. It also asserts that an edited `100644` file stays `100644`
    and that `git status --porcelain` is clean.
  - `a mode change with no content change is committed as the repair made it`,
    `an added script is not guessed executable` and
    `after a base merge, a mode the base itself dropped is kept` pin the limits
    of the guard. They are green on base by design. The merge case holds through
    either the merged-tree baseline or the `MERGE_HEAD` exclusion, so it does
    not distinguish the two baselines.
  - `after a clean base merge, a script the base added executable keeps its bit when the repair rewrites it`
    pins the merged-tree baseline: the base adds a `100755` script, the merge is
    clean, and the repair rewrites it at the default mode. It asserts HEAD
    records `100755`. It was observed failing when `checkBaseline` was changed
    to `"HEAD"` (the path is then an add, so nothing is restored) and passes
    with `sync.tree`.
  - `after a conflicted base merge, a mode the base itself dropped is kept`
    passes the arguments the production caller passes after a conflicted merge
    (`checkBaseline: "HEAD"`). It conflicts in `shared.txt` while the base also
    edits `tool.sh` and drops its bit, and the repair's edit drops the bit on
    the PR's own `own.sh`. It asserts `tool.sh` stays `100644`, `own.sh` is
    restored to `100755` and the tree is clean. It was observed failing on the
    previous head (`tool.sh` committed as `100755`) and passes now.
- `deno task test:unit tests/babysitter_exec_bit_5715_test.ts tests/fleet_pr_babysitter_single_push_test.ts tests/fleet_pr_babysitter_git_hardening_test.ts`:
  32 passed, 0 failed. All 843 tests in `tests/*babysit*_test.ts` pass.
  `deno fmt --check`, `deno lint` and `deno check` on the changed files are
  clean.
- `./quality.sh` (run before the conflicted-merge fix; the worker re-runs it on
  this head): every stage passed except `deno tests`, where 40229 tests passed
  and 1 failed. The failure was
  `Issue #5849 (live, optional): the credential files mounted in the running container belong to the coding agent's account`
  in `worker/deno/tests/credential_isolation_5849_test.ts`, with
  `PermissionDenied … lstat '/home/vibe/.vibe-coder/credentials/gh'`. That live
  probe runs only inside an agent container, CI ignores it, and this diff does
  not touch it. It is tracked as #6082.
- Not done: no end-to-end babysitter repair was run against the private
  repository. The fix is shown by the real-git tests above.
