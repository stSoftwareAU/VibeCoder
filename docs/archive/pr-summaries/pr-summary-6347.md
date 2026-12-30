# Launcher: warn and start when the host Rust executable cannot be installed

## Summary

`run.sh` and `run.ps1` stopped when the recheck after the checkout update could
not install the host `vibecoder` executable. Any host whose Rust is not exactly
the pinned version failed that recheck on every start, so it finished the cycle
that brought the new launcher and never started another. The recheck now warns on
stderr and in `run_core.log`, and the worker starts.

Closes #6347

## Spec

### Intent and Rationale

- No launcher command runs the host executable yet, so refusing to start
  protected nothing and took working hosts out of service.
- Setup does not install the pinned Rust until #6240.

### Essential Design Decisions

- The recheck must stop the launch again in the change that first calls the
  executable. The code comments and `docs/DEPLOYMENT.md` say so, and name #6240.
- The installer itself is unchanged: it still exits non-zero, names the cause
  and leaves the installed executable as it was, as #6238 asks.
- `Install-HostVibecoder -Fatal` had one caller, which no longer needs it, so
  the switch is removed.

### Undiscoverable Facts

- A host already stopped by this recovers without a visit, provided something
  still starts its launcher: the checkout update runs before the recheck, so the
  next start fetches this change.

## Evidence

- Launcher change with no visual surface, so no screenshots.
- Read and updated `docs/DEPLOYMENT.md`, "Host Rust executable", with its
  diagram.
- In `worker/deno/tests/host_vibecoder_install_test.ts` the two `run.sh` cases
  fail on the old launcher and pass on the new one.
- With Deno 2.9.10: the launcher suites passed (85 and 141 tests), and so did
  `deno fmt --check`, `deno lint` and markdownlint on the changed document.
- PowerShell was not available where this was written, so the `run.ps1` cases
  were skipped there and only CI runs them. ShellCheck was not available either.

## Test Plan

- `host_vibecoder_install_test.ts`: the two "reports build failure" cases
  expected exit 1 and a recorded launch failure. They are replaced by two cases
  for each launcher, a failed build and a Rust other than the pin, which expect
  both warnings, exit 0, the installed executable unchanged and the worker
  container started. Issue #6347 requires it: "With a Rust other than the pin,
  the launcher warns, exits 0 and starts the container" and "With the pinned
  Rust but a failed build, the launcher warns, exits 0 and starts the
  container".

## Merge verification

- CI: not yet verified.
- Code review: awaiting code review.
