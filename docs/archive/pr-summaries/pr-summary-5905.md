# PR Summary — Issue #5905: egress proxy rides out transient DNS failures and stops logging idle reaping as denials

## Summary

`egress-proxy.log` over 123 runs showed 380 `resolve-failed` denials for
allowlisted hosts and 154 `idle-timeout` lines that are not refusals at all:

- `worker/deno/lib/egress_proxy.ts`: every DNS resolution attempt is now
  bounded by a per-attempt timeout (`resolveTimeoutMs`, default 5000 ms), and a
  bounded number of retries (`resolveRetries`, default 2, with
  `resolveRetryDelayMs` between attempts) follows a failure before the
  connection is refused `resolve-failed`. A client the idle timer already cut
  off skips the remaining retries. A head-phase idle cut-off now logs
  `formatEgressIdle` — an `[EGRESS_IDLE] host=<h> port=<n>` line — instead of a
  denial; `idle-timeout` leaves the `EgressDenyReason` set, and every remaining
  refusal still gets its 403. Option validation runs before the listener binds,
  so a bad option fails without touching the network.
- `worker/deno/lib/apple_egress_controls.ts`: `appleAllowedPaths` skips `*.`
  wildcard allowlist entries — a pattern cannot be resolved or probed — and
  takes an injectable probe seam for tests.
- `docs/CONTAINMENT.md`: the refusal table drops the `idle-timeout` row, the
  Bounds and Refusals paragraphs describe the `[EGRESS_IDLE]` line and the
  bounded resolve attempts, and `worker/deno/tests/containment_docs_test.ts`
  pins the new wording.
- Tests: three new socket scenarios drive the retry, retry-exhaustion and
  timeout paths through the harness seams; `formatEgressIdle` and option
  validation unit tests; an `appleAllowedPaths` wildcard-skip test.

## Spec

### Intent and Rationale

- In ~4 of the last 124 runs the proxy's resolver answered NXDOMAIN or timed
  out for valid allowlisted hosts (`api.github.com`, `github.com`,
  `api.anthropic.com`, `chatgpt.com`) for minutes at run start. During the most
  recent burst the worker's own `gh` calls (branch-cleanup probes) failed with
  `Forbidden` — the proxy's 403 — at the same second the deny lines were
  written. The proxy had one unbounded resolution attempt, so one DNS blip was
  a hard refusal for every connection in the window.
- 123 of the 380 `resolve-failed` lines are the Apple allowed-paths self-check
  probing the literal wildcard entry `*.oaiusercontent.com`: one guaranteed
  failure every run, polluting the denial log and the self-check's own report.
- Head-phase idle reaping (browser and CLI keep-alive preconnects that connect
  and never send a head) logged `[EGRESS_DENIED] … reason=idle-timeout` though
  nothing was refused and no 403 was sent. An operator reading the log sees
  blocked egress where there is normal connection reaping.

### Essential Design Decisions

- The retry lives in the proxy, not in any client: every client (gh, the
  Claude SDK, curl) benefits from the same bound, and the observed harm was
  worker `gh` calls, which have no per-call retry.
- The worst case is bounded below the idle timer: 2 retries × (5 s timeout +
  500 ms delay) ≈ 11 s against the 60 s idle cut-off, so a hung resolver can no
  longer pin a connection until the idle timer mislabels the client as idle.
- A client already cut off by the idle timer skips the remaining retries, so a
  dead connection never burns DNS queries.
- `[EGRESS_IDLE]` keeps the diagnostic (preconnect reaping is useful to see)
  without claiming a refusal; `formatEgressIdle` sanitises and redacts the host
  exactly as a denial line does.
- The wildcard skip lives in `appleAllowedPaths`, the probe-list source, so the
  proxy never receives a literal `*.` CONNECT from the self-check.
- Validation moved before `Deno.listen`: a bad option fails fast and the
  validation test needs no network permission.

### Undiscoverable Facts

- The run-start NXDOMAIN bursts are upstream of the proxy: the host resolves
  through Tailscale magicDNS and Deno renders an upstream NXDOMAIN as
  "no records found for Query …". The retry rides out sub-second blips; a
  minutes-long upstream DNS outage still fails fast, and the worker self-heals
  at WARNING level (retry next sweep). Fixing the outage itself belongs to the
  host network/runtime layer, not this module.
- The 112 `capacity` refusals (one run) and 922 `method` denials (one run) are
  historical one-offs and are deliberately unchanged.

## Evidence

Proxy and self-check behaviour change; no launcher, prompt or UI files.

- Retry path: `resolve-retry-then-tunnel` (first resolution fails, the retry
  succeeds, the tunnel carries the established connection, no denial line);
  `refuse-after-resolve-retries` (three attempts, one `resolve-failed` line and
  one 403 whose body carries no detail); `resolve-timeout-bounds-hang` (a
  resolver that never settles is bounded per attempt, and the refusal detail
  names the timeout).
- Idle path: `cut-off-idle-client` and `idle-race-delayed-resolver` now expect
  `[EGRESS_IDLE]` lines; an established tunnel idling out still writes no line.
- Self-check: the new `appleAllowedPaths` test shows `api.example,*.cdn.example,www.example`
  probing only `api.example` and `www.example`.
- Docs: `containment_docs_test.ts` pins the new Refusals and Bounds wording and
  the all-`yes` 403 column.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — A resolution attempt is bounded by a timeout, a bounded number of
  retries follows a failure, and only exhausted retries produce the
  `resolve-failed` refusal and its 403 — evidence: socket scenarios
  `resolve-retry-then-tunnel`, `refuse-after-resolve-retries`,
  `resolve-timeout-bounds-hang` in
  `worker/deno/tests/support/egress_proxy_socket_scenarios.ts`, driven by
  `worker/deno/tests/egress_proxy_test.ts` — reviewer: met
- **met** — A head-phase idle cut-off is logged as an `[EGRESS_IDLE]` line,
  never as a denial, and sends no 403; `idle-timeout` leaves the
  refusal-reason set — evidence: scenarios `cut-off-idle-client` and
  `idle-race-delayed-resolver`; `formatEgressIdle` unit tests in
  `worker/deno/tests/egress_proxy_test.ts`; the reason table in
  `docs/CONTAINMENT.md` and its pins in
  `worker/deno/tests/containment_docs_test.ts` — reviewer: met
- **met** — The Apple allowed-paths self-check skips `*.` wildcard allowlist
  entries instead of probing the literal pattern — evidence:
  `worker/deno/tests/apple_egress_controls_test.ts` "Apple allowed-paths probe
  skips wildcard allowlist entries, which cannot be resolved or probed" —
  reviewer: met
- **met** — CONTAINMENT.md and the denial-contract tests state the new refusal
  and idle behaviour — evidence: `worker/deno/tests/containment_docs_test.ts`
  passes against the edited `docs/CONTAINMENT.md` — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — workflow files untouched; no shared label caches; no retyped
  live-value pins beyond the changed wording; no test-only members;
  Australian English throughout; commits are single-purpose. Review-enforced
  rules checked: drift-test scoping and live values, dummy and "how" tests,
  re-implemented helpers, edited expectations still failing without their rule
  (the scenario edits failed on the old `[EGRESS_DENIED] … reason=idle-timeout`
  lines and the missing options before the implementation landed).

## Test Plan

- New socket scenarios drive the proxy over real 127.0.0.1 sockets with the
  injected resolver seam: transient failure then success; exhausted retries;
  a never-settling resolver bounded by `resolveTimeoutMs`. Each asserts the
  resolver call count, the single logged line and the absence of any dial.
- `deno task test:unit` over the touched test files
  (`egress_proxy_test.ts`, `apple_egress_controls_test.ts`,
  `containment_docs_test.ts`, `egress_selfcheck_test.ts`): 99 passed, 0 failed.
  The pre-existing slow-file warning on `egress_proxy_test.ts` (child-process
  scenario spawn overhead, 1.07 s against the 1.00 s budget) predates this
  change and is a warning, not a failure.
- `deno task check` type-checks the whole worker cleanly.
- CI runs the wide unit and integration suites, the PR-summary gates and
  markdownlint.
