## Summary

Two tests in `worker/deno/tests/fleet_babysitter_chromium_check_4738_test.ts`
start the real babysitter CLI under a 30-second limit. When the checkout is a
host mount and the host is busy, loading the worker graph takes longer than
that, so the tests fail on a tree they have nothing to do with. The suite now
runs in the serial pass, and its children get the 180-second hang watchdog that
a sibling suite already used. Both tests still run and every assertion is
unchanged. Closes #5728.

## Spec

### Intent and Rationale

- The failing assertion is the timeout. Reproduced from a host-mounted checkout,
  the supervisor test fails on `timedOut` with `Timed out after 30000ms`, and
  the watch test fails with exit code 124 instead of 0.
- The serial pass alone was not enough. Run by itself while four other passes
  loaded the same mount, the suite still hit 30 s in three of three runs, so the
  limit changed as well.

### Essential Design Decisions

- `CLI_HANG_WATCHDOG_MS` moved from `fleet_babysitter_app_test.ts` to the
  fixture both suites already import, so there is one value. It tells a hang
  from an exit; it is not a speed target. The Chromium suite's `deno info` call
  uses it too, in place of 10 s.
- The issue proposed only the serial-pass entry for this case. The longer limit
  is an addition, made for the reason above.
- `launcher_parity_test.ts` is unchanged, as the issue asks unless it is named
  again. Its named test passed in all five contended passes.
- No change to what the gate blocks, the fork comparison, the attempt or handoff
  limits, or auto-merge.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@a8e0e236a181 — since
  2026-12-02T06:16:40Z (issue opened) — 11 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE. Classification: **actionable**. The
  files the record could not check were checked by path through the API: no
  commit since then touched the failing suite or `INTENT.md`, and none of the
  listed commits adds this suite to the manifest.
- The original babysitter host logs were not available. The cause comes from a
  reproduction with the same two tests failing, not from those logs.
- The contention was produced by running several passes in one container. The
  real load on the babysitter host at the time is unknown.

## Evidence

No UI change. The timings below were taken on a shared host and are indicative.
"Host mount" is a read-only virtiofs checkout of the base commit, the same kind
of mount as the repair clone on an Apple container host.

| Checkout and load                                       | Supervisor test        | Watch test             |
| ------------------------------------------------------- | ---------------------- | ---------------------- |
| VM-local, suite alone                                   | 0.6–0.7 s              | 0.4 s                  |
| Host mount, beside one other suite                      | 4.2–4.6 s              | 3.9–4.1 s              |
| Host mount, full parallel pass                          | 8 s                    | 6 s                    |
| Host mount, five parallel passes at once                | failed at 30 s, 5 of 5 | failed at 30 s, 5 of 5 |
| Host mount, suite alone beside four passes, 30 s limit  | failed at 30 s, 3 of 3 | failed at 30 s, 3 of 3 |
| Host mount, suite alone beside four passes, 180 s limit | passed, 4 of 4         | passed, 4 of 4         |

The two "suite alone beside four passes" rows count runs made while the load
lasted. With the 30 s limit, a fourth run passed (19 s and 3 s) as the load
ended. With the 180 s limit, the load had started to fall by the fourth run. The
180 s row used a copy of the base suite with only the limits changed, because
the mount is read-only.

A cold module cache was ruled out: the suite passed in 2.2 s with a cache
holding only the image's seed.

`worker/deno/tests/fleet_babysitter_app_test.ts` (the non-watch container repair
test) also reached its existing 180 s watchdog in the five-pass run. It took 35
s in a single full pass, and no handoff cited in the issue names it, so its
limit is unchanged.

## Test Plan

- `worker/deno/tests/fleet_babysitter_chromium_check_4738_test.ts`: three
  timeouts changed (10 s and twice 30 s, now 180 s). No assertion was added,
  removed or edited, so the coverage is the same. The two tests are their own
  regression test: red on the base code under the load above, green with the
  longer limit.
- `worker/deno/tests/fleet_babysitter_app_test.ts`: imports the constant instead
  of defining it. Same value, no assertion changed.
- `worker/deno/tests/parallel_unsafe_test_manifest_test.ts` and
  `worker/deno/tests/unit_test_time_budget_test.ts` (both unchanged) check that
  the new manifest entry gives a reason, names a real file and is exempt from
  the time budget.
- `deno task test:unit` on those four files plus
  `worker/deno/tests/parallel_safety_cap_test.ts` and
  `worker/deno/tests/unit_test_passes_test.ts`: passed, 114 in the parallel pass
  and 20 in the serial pass. The serial pass held only the Chromium suite.
- `deno task test:unit --serial-only`: passed, 1040 passed, 0 failed, 2 ignored
  (5m27s), with the Chromium suite included.
- `deno fmt --check` and `deno lint` over `worker/deno`, and `deno check` on the
  changed test and manifest files: passed.
- `./quality.sh` did not finish. It was stopped at 900 s before the unit-test
  stage reported. Every stage that reported passed, except config integration
  and checkov, which were skipped.
- The full parallel pass was not run on this branch. On the base commit in the
  same container it had one failure out of 40,429 tests:
  `worker/deno/tests/credential_isolation_5849_test.ts`, a live check that is
  refused permission to read this container's credential mount. This branch
  touches nothing that test uses.

<!-- vibe-quality-gate-skipped reason="./quality.sh exceeded its 900 s bound in the unit-test stage; the serial pass and the targeted checks were run separately" -->
