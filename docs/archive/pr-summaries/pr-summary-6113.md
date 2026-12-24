## Summary

The container's egress allowlist refused `api.jsr.io` and `api.osv.dev`, the two
hosts that supply publish times and advisories to the dependency refresh. The
refresh refuses a change when that evidence is unknown, so a refresh that needed
either host was reverted. Both exact hosts are now on the built-in list.

Closes #6113.

## Spec

### Intent and Rationale

- The refusal on unknown evidence stays as it is. Only the missing hosts are
  added, so the lookups can answer.

### Essential Design Decisions

- `api.jsr.io` is a `registry` host, beside `jsr.io`. The fleet review's
  secret-exposure scan therefore accepts it as a package host.
- `api.osv.dev` has a new purpose, `advisory`. `PACKAGE_HOSTS` in
  `worker/deno/lib/fleet_review_secret_scan.ts` is built from `registry` and
  `github` hosts, so a workflow's network command to OSV is still a finding.
- Both entries are exact hosts, not `*.jsr.io` or `*.osv.dev`.
- For the reviewer to weigh: the container can now reach two more hosts,
  whichever process inside it asks.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@b2bd9f99574b — since
  2026-12-23T00:43:04Z (issue opened). Classification: **actionable**. The
  worker's check was unverified, so the commits API was queried for each code,
  test and doc file the issue names for this change. None has a commit on `main`
  since then, and the repository has no root `INTENT.md`.
- From inside this run's container, before the change is deployed, `curl` to
  each host ended with `CONNECT tunnel failed, response 403`.
- The fix takes effect when a worker container is launched from the merged code,
  because the launch plan passes the list to the proxy.

## Evidence

Backend change with no visual surface.

- Red: with only the tests changed, `egress_allowlist_test.ts` had 9 failures
  (the expected lists and the new exact-host test) and
  `fleet_review_secret_scan_test.ts` had 1 (the `api.jsr.io` control).
- Green: those two files plus the containment docs, container launch, egress
  proxy and recovery authority tests gave 412 passed, 0 failed.
- `./quality.sh`: **failed** in its `deno tests` stage, with 40472 passed and 1
  failed. The failure is the live credential-mount probe in
  `worker/deno/tests/credential_isolation_5849_test.ts`:
  `PermissionDenied … lstat '/home/vibe/.vibe-coder/credentials/gh'`. The same
  test fails the same way on the base commit `b2bd9f99`, and open issue #6082
  tracks it. Because of it, the gate did not start its serial pass of 48 tests.
  `config integration` and `checkov` were skipped; every other stage passed.
- Not checked: a real refresh through the proxy with the new list. That needs a
  container launched from this code.

## Test Plan

- `worker/deno/tests/egress_allowlist_test.ts`: the expected lists gain both
  hosts, as the issue asks ("Add both hosts to the expected lists"). No
  assertion was removed, and the exact-order comparisons remain. New test:
  `resolveEgressAllowlist - the JSR and OSV API hosts are exact entries, not wildcards (Issue #6113)`.
- `worker/deno/tests/fleet_review_secret_scan_test.ts`: new test
  `a workflow command to the advisory host is not a package-host call (Issue #6113)`.
  A `curl` to `api.osv.dev` is a "non-package host" finding, and the
  `api.jsr.io` control is silent. The finding half was already green on the
  base; it guards against giving OSV a package-host purpose.
- `worker/deno/tests/containment_docs_test.ts` (unchanged) compares the host
  table in `docs/CONTAINMENT.md` with the rules, and passes.
