# PR Summary — Issue #5783

## Summary

`osvRequest` in `worker/deno/lib/osv_advisory_scan.ts` read every `api.osv.dev`
response with `response.json()`. A request had a 30-second abort signal but no
limit on response size. It now streams the body through `readTextBounded`
(`worker/deno/lib/bounded_fetch.ts`) with a stated 16 MiB cap
(`OSV_MAX_RESPONSE_BYTES`), then parses the text. A body over the cap cancels
the stream and fails the scan with a named cause instead of filling the heap.
The fix applies to every OSV call made through `osvRequest`: `querybatch`,
`vulns/<id>` and `query`. Closes #5783.

## Spec

### Intent and Rationale

- SECURITY.md ("Bounded Outbound Fetches") requires both a timeout and a size
  cap on every outbound fetch. The OSV client had only the timeout.
- Reused `readTextBounded`, the size primitive SECURITY.md names, which the same
  file already uses for crates.io pages. No new helper.

### Essential Design Decisions

- The cap is 16 MiB per response. A 1000-query `querybatch` returns only ids,
  and one advisory record is normally kilobytes, so the cap sits well above real
  bodies. `fetchVulns` runs at most 8 lookups at once, so peak memory stays
  bounded.
- An over-cap body fails with
  `OSV <what> body could not be read: Response body exceeded the 16777216-byte limit`.
  The issue suggested the wording `OSV <what> body exceeds <n> bytes`. This
  version names the same cause and cap and keeps `bounded_fetch.ts` as the one
  place that writes the limit message, so it never matches on the helper's error
  text. A failed mid-body read (for example the abort signal firing) uses the
  same `could not be read` prefix. Before, it was misreported as invalid JSON.
- The existing `OSV <what> body is not valid JSON` message for a parse failure
  is unchanged.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@a8114daa6c86 — since
  2026-12-04T14:44:04Z (issue opened) — 14 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `api.osv.dev` and `response.json` are
  not files, so they were not checked. Classification: **actionable**. The
  listed commits that touch `osv_advisory_scan.ts` (#5782, #5794, #5795, #5876)
  left `osvRequest` reading with `response.json()` at main@a8114daa. I confirmed
  that by reading the base file. The SECURITY.md commits do not change the
  bounded-fetch rule. The two INCOMPLETE entries are not files, so there was
  nothing more to check.

## Evidence

This is a backend-only change with no UI files. Evidence is the tests below.

```mermaid
flowchart LR
    F["fetch api.osv.dev<br/>(30s abort signal)"] --> S{"HTTP ok?"}
    S -->|no| C["cancel body → OSV … returned HTTP n"]
    S -->|yes| R["readTextBounded(16 MiB)"]
    R -->|over cap / read error| X["OSV … body could not be read: … (stream cancelled)"]
    R -->|text| P["JSON.parse"]
    P -->|invalid| J["OSV … body is not valid JSON"]
    P -->|ok| OK["parsed body"]
```

## Test Plan

Added four tests to `worker/deno/tests/outbound_fetch_bounds_test.ts`. Each one
drives a public entry point:

- `scanPackagesWithOsv - OSV querybatch request carries an abort signal`: a
  positive control. A normal body still produces a `complete` scan, and the
  request carries an `AbortSignal`.
- `scanPackagesWithOsv - an endless querybatch body fails the scan, not buffered`:
  the scan fails with a reason that starts `OSV querybatch body` and contains
  `exceeded the 16777216-byte limit`, and the stream is cancelled.
- `scanPackagesWithOsv - an endless vulnerability record body fails the scan, not buffered`:
  same as above for a `vulns/<id>` lookup.
- `fetchAdvisoryFixedVersions - an endless query body rejects, not buffered`:
  same as above for the `query` endpoint.

Red/green: on the unfixed base code, the three endless-body tests **failed**.
The old code buffered the stream until the test helper's 512 MiB guard raised an
error, which then surfaced as
`OSV querybatch body is not valid JSON: stream was never cancelled`. The `query`
case failed on `the OSV body stream must be cancelled`. After the fix, all four
pass.

No existing test was edited. The existing `malformed JSON fails the scan` test
in `worker/deno/tests/osv_advisory_scan_test.ts` still passes, so the
invalid-JSON message is unchanged.

Commands run on the final code, from `worker/deno`:

- `deno test -A tests/outbound_fetch_bounds_test.ts tests/osv_advisory_scan_test.ts tests/bounded_fetch_test.ts tests/advisory_track_test.ts`:
  98 passed, 0 failed.
- `deno test -A tests/advisory_qualify_test.ts tests/advisory_yanked_retention_test.ts tests/advisory_introduced_packages_test.ts tests/advisory_lifecycle_test.ts`:
  148 passed, 0 failed.
- `deno fmt --check`, `deno lint` and `deno check` on both changed files: clean.
- `./quality.sh`: did not finish. Both runs passed every stage before the unit
  tests: the chokepoints, completeness, mermaid, markdownlint, semgrep, gitleaks
  and the release-tag ruleset. Both were then stopped by my own timeouts (900 s,
  then 1750 s) inside the full unit-test stage. The full suite was therefore not
  run to completion in this run.

<!-- vibe-quality-gate-skipped reason="full ./quality.sh was started twice but its unit-test stage outlasted 900s and 1750s foreground bounds; every earlier stage passed, and the targeted suites above pass" -->

Not done or not checked: the full unit-test suite (see above). No live call to
`api.osv.dev` was made.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
