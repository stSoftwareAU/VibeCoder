# Advisory lifecycle contract (Issue #5717)

> **Not wired yet.** These are pure, tested modules that define the contract.
> Nothing calls them yet: the dependency-audit workflow, the Dependabot feed and
> the alert-feed idle task do not use them yet, and the worker files no tracking
> issue from them yet. Wiring them in is the remaining work of #5717.

The modules live in `worker/deno/lib/`. They do no I/O and read no environment.

| Module                        | Responsibility                                                              |
| ----------------------------- | --------------------------------------------------------------------------- |
| `advisory_identity.ts`        | Advisory id normalisation, the `ecosystem:package` key, cross-feed grouping |
| `advisory_fix_suitability.ts` | Chooses the fix that the repository's minimum dependency age allows         |
| `advisory_lifecycle.ts`       | Tracking-issue marker, body, reconciliation and release qualification       |

## Identity and cross-feed aliasing

`normaliseAdvisoryId` trims the id, rejects anything over 64 characters and
returns a canonical form or `null`:

- CVE ids (`CVE-YYYY-NNNN` or longer) and RUSTSEC ids are upper-cased.
- GHSA ids keep an upper-case `GHSA-` prefix and lower-case the three
  four-character groups. Each group uses only the characters
  `23456789cfghjmpqrvwx`.

`dependencyKey(ecosystem, packageName)` returns `ecosystem:package`. It
lower-cases the ecosystem, trims both parts, and throws when either is empty.

`mergeObservations` groups observations that share a dependency key and at least
one recognised advisory id. Grouping is transitive: if A shares an id with B and
B with C, all three form one group. Each group reports:

- sorted, de-duplicated aliases, resolved versions, inventories, sources and
  source URLs;
- the highest severity, ranked `unknown` < `low` < `moderate` < `high` <
  `critical`;
- `knownExploited` when any member sets it.

Malformed input throws. An observation with no recognised advisory id throws in
`mergeObservations`. Unrecognised aliases alongside a recognised one are
ignored. `sharesAdvisory` reports whether two alias lists have a recognised id
in common.

## Suitable fix

`assessFixSuitability` takes the patch status, the candidate patch versions, and
the repository's own minimum dependency age in hours. The caller must pass that
minimum; the module supplies no default of its own. `null` or `0` means no
minimum, and a negative or non-finite value throws.

The rules run in this order, and the first that applies decides:

1. Patch status `unknown` gives `unknown`.
2. Status `no-patch` with no candidates gives `no-suitable-fix`
   (`reason: "no-patch"`). With candidates listed, it gives `unknown`.
3. Status `patched` with no candidates gives `unknown`.
4. The newest eligible candidate wins. Eligible means compatible and, when a
   minimum applies, published at least that long ago. The result is `suitable`
   with `via: "age-eligible"`. Newest means by publication time, then by
   version.
5. An authorised scoped exception gives `suitable` with
   `via: "authorised-exception"`. The exception needs a `scope` equal to the
   dependency key, non-blank `authorisedBy` and `evidenceUrl`, and an
   `evidenceUrl` starting with `https://`. It waives the age rule only: the
   candidate must still be `compatible: true` and dated.
6. A candidate whose compatibility is unknown, or whose publication date is
   unknown while a minimum applies, gives `unknown`. This check precedes rule 7,
   so an indeterminate candidate is never reported as a no-fix result.
7. Compatible candidates that are too young give `no-suitable-fix` with
   `reason: "too-young"`. The result names the soonest such candidate and sets
   `eligibleAt` to its publication time plus the minimum age.
8. Otherwise every remaining candidate is incompatible. The result is
   `no-suitable-fix` with `reason: "incompatible"`, the newest such candidate,
   and `eligibleAt: null`.

## Tracking state and marker

There is one tracking issue per advisory and dependency. The worker finds it
again by the marker on the body's first line:

```text
<!-- vibe-advisory-track key="npm:left-pad" aliases="GHSA-7p2c-4hm3-jw9x" state="deferred" first-seen="2026-12-01T00:00:00.000Z" recheck="2026-12-10T00:00:00.000Z" -->
```

The fields are `key`, `aliases` (comma-separated, normalised), `state`,
`first-seen` and `recheck` (empty when no review date applies). Values are
quote-free and at most 200 characters. `parseTrackingMarker` reads only the
first line, tolerates a trailing carriage return, and returns `null` for any
malformed marker.

`stateFor` maps the suitability to a state:

- `actionable`: a suitable fix exists.
- `deferred`: no suitable fix yet (too young, incompatible or no patch).
- `unknown`: the fix status cannot be determined.

`recheckFor` sets the review date for a deferred advisory. Too-young advisories
are reviewed on their `eligibleAt` date. Others are reviewed one
`reviewIntervalHours` after the scan, which must be finite and above zero.
Actionable and unknown advisories carry no review date.

`reconcileAdvisories` decides the actions for a scan:

- A failed scan returns `{ ok: false, reason }` with no actions.
- In a complete scan, each group matches the tracked issues with the same
  dependency key that share an alias. The lowest issue number is kept.
- With no match, the action is `create`.
- With a match, where the group is actionable and the kept issue is not, the
  action is `promote`. The same issue moves to actionable, from deferred or
  unknown.
- Otherwise the action is `update`, which refreshes the state, review date and
  escalation in place.
- Other matches of the same group are `close-duplicate`, pointing at the kept
  issue.
- A tracked issue that no group claims is `close-resolved`. This happens only on
  a complete default-branch scan.

`escalate` is true when `knownExploited` is set, or when severity is `critical`
and the state is not actionable.

```mermaid
stateDiagram-v2
    [*] --> deferred: create, no suitable fix yet
    [*] --> actionable: create, suitable fix
    [*] --> unknown: create, fix status unknown
    deferred --> actionable: promote
    unknown --> actionable: promote
    deferred --> closed: close-resolved or close-duplicate
    actionable --> closed: close-resolved or close-duplicate
    unknown --> closed: close-resolved or close-duplicate
    closed --> [*]
```

`update` changes an open issue in place and is not drawn.

## Issue body fields

`renderTrackingIssueBody` writes the marker on line one, then these bullets in
order:

- `Advisory aliases`, `Dependency`, `Affected resolved versions`.
- `Inventories`: in a public repository this reads
  `withheld in a public repository`, and the inventories are not listed.
- `Severity`, `Sources`, `Source URLs`, `First seen`.
- `Verified fixed version`: `<version> via <via>` when suitable; `unknown`;
  `none` for no-patch; otherwise
  `none suitable yet (<reason>; candidate <version> published <date>, eligible <date>)`.
- `Fix available since`: the publication date of the suitable fix, else `n/a`.
- `Remediation deadline`:
  `per canonical policy — no numerical deadline is defined yet`.
- `Next review`: the review date, or `next scan`.
- `Escalation`, only when escalation applies:
  `owner review for mitigation is required even without a suitable fix.`

Free-text values pass through `scrubUntrustedText`, and newlines are collapsed
so each value stays on one bullet.

## Release qualification

`qualifyRelease` takes the scan and each group's suitability:

- A failed scan fails, with the reason `advisory scan failed: <reason>`.
- Any `unknown` fails, with the reason `unknown fix status: <reason>`.
- Any `suitable` fix fails, with the reason
  `suitable fix available: <version> — remediate before merge`.
- Otherwise the release passes, with `trackedWithoutSuitableFix` set to the
  count of `no-suitable-fix` results. Unfixable advisories never block a release
  on their own.
