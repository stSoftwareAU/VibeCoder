/**
 * Tests for advisory_lifecycle.ts — the deduplicated advisory tracking-issue
 * lifecycle and merge qualification (Issue #5717).
 *
 * Covers: the tracking marker round-trip and its first-line-only, bounded
 * parsing; the tracking-issue body render (public-repository withholding,
 * `none`/`unknown` fix states, escalation, marker neutralisation);
 * reconciliation across repeated, cross-feed, unfixable, too-young, newly
 * fixable, duplicate, failed-feed and empty scans; and merge qualification.
 *
 * Uses Australian English throughout (behaviour, neutralised, normalise, etc.).
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import type { AdvisoryGroup } from "../lib/advisory_identity.ts";
import type { FixSuitability } from "../lib/advisory_fix_suitability.ts";
import {
  type ExposureFinding,
  mergeExposureFindings,
  parseTrackingMarker,
  type QualificationScan,
  qualifyMergeCandidate,
  type ReconcileAction,
  reconcileAdvisories,
  renderTrackingIssueBody,
  renderTrackingMarker,
  type ScanOutcome,
  type TrackedAdvisory,
} from "../lib/advisory_lifecycle.ts";

const NOW = new Date("2026-12-03T00:00:00.000Z");
const INTERVAL_HOURS = 168;
const WEEK_LATER = "2026-12-10T00:00:00.000Z";
const FIRST_SEEN = "2026-12-01T00:00:00.000Z";

const MARKER =
  '<!-- vibe-advisory-track key="npm:lodash" aliases="CVE-2026-1234,GHSA-7p2c-4hm3-jw9x" state="deferred" first-seen="2026-12-01T00:00:00.000Z" recheck="2026-12-08T00:00:00.000Z" -->';

Deno.test("tracking markers read legacy ownership as unknown and reject reserved owned labels", () => {
  const old = parseTrackingMarker(MARKER)!;
  assertEquals(old.ownedLabels, undefined);
  const owned = renderTrackingMarker({
    ...old,
    ownedLabels: ["security", "idle-task"],
  });
  assertEquals(parseTrackingMarker(owned)?.ownedLabels, [
    "idle-task",
    "security",
  ]);
  assertThrows(
    () => renderTrackingMarker({ ...old, ownedLabels: ["work-on"] }),
    Error,
    "unmanaged owned label",
  );
  assertEquals(
    parseTrackingMarker(
      owned.replace(
        'owned-labels="idle-task,security"',
        'owned-labels="work-on"',
      ),
    ),
    null,
  );
  assertEquals(
    parseTrackingMarker(
      owned.replace(
        'owned-labels="idle-task,security"',
        `owned-labels="${" ".repeat(65536)}!"`,
      ),
    ),
    null,
  );
});

const LODASH: AdvisoryGroup = {
  dependencyKey: "npm:lodash",
  aliases: ["CVE-2026-1234", "GHSA-7p2c-4hm3-jw9x"],
  resolvedVersions: ["4.17.20"],
  inventories: ["worker/deno/deno.lock"],
  severity: "high",
  sourceUrls: ["https://github.com/advisories/GHSA-7p2c-4hm3-jw9x"],
  sources: ["github-advisory"],
  knownExploited: false,
};

const MINIMIST: AdvisoryGroup = {
  dependencyKey: "npm:minimist",
  aliases: ["CVE-2026-5555"],
  resolvedVersions: ["1.2.5"],
  inventories: ["worker/deno/deno.lock"],
  severity: "low",
  sourceUrls: [],
  sources: ["osv"],
  knownExploited: false,
};

const NO_PATCH: FixSuitability = {
  kind: "no-suitable-fix",
  reason: "no-patch",
  candidate: null,
  candidatePublishedAt: null,
  eligibleAt: null,
};

const TOO_YOUNG: FixSuitability = {
  kind: "no-suitable-fix",
  reason: "too-young",
  candidate: "4.17.21",
  candidatePublishedAt: "2026-12-02T00:00:00.000Z",
  eligibleAt: "2026-12-09T00:00:00.000Z",
};

const SUITABLE: FixSuitability = {
  kind: "suitable",
  version: "4.17.21",
  publishedAt: "2026-11-01T00:00:00.000Z",
  via: "age-eligible",
};

const UNKNOWN: FixSuitability = {
  kind: "unknown",
  reason: "registry unreachable",
};

const complete = (
  groups: AdvisoryGroup[],
  defaultBranch = true,
): ScanOutcome => ({
  kind: "complete",
  groups,
  defaultBranch,
  coverage: ["a".repeat(64)],
});

function tracked(
  issueNumber: number,
  over: Partial<TrackedAdvisory> = {},
): TrackedAdvisory {
  return {
    issueNumber,
    dependencyKey: "npm:lodash",
    aliases: ["CVE-2026-1234"],
    state: "deferred",
    firstSeen: FIRST_SEEN,
    recheckAt: WEEK_LATER,
    coverage: ["a".repeat(64)],
    ...over,
  };
}

function run(
  scan: ScanOutcome,
  trackedList: TrackedAdvisory[],
  suitabilityOf: (g: AdvisoryGroup) => FixSuitability,
): ReconcileAction[] {
  const result = reconcileAdvisories({
    scan,
    tracked: trackedList,
    suitabilityOf,
    now: NOW,
    reviewIntervalHours: INTERVAL_HOURS,
  });
  if (!result.ok) throw new Error(result.reason);
  return result.actions;
}

Deno.test("renderTrackingMarker and parseTrackingMarker round-trip", () => {
  const rendered = renderTrackingMarker({
    dependencyKey: "npm:lodash",
    aliases: ["CVE-2026-1234", "GHSA-7p2c-4hm3-jw9x"],
    state: "deferred",
    firstSeen: FIRST_SEEN,
    recheckAt: "2026-12-08T00:00:00.000Z",
  });
  assertEquals(rendered, MARKER);
  assertEquals(parseTrackingMarker(rendered), {
    dependencyKey: "npm:lodash",
    aliases: ["CVE-2026-1234", "GHSA-7p2c-4hm3-jw9x"],
    state: "deferred",
    firstSeen: FIRST_SEEN,
    recheckAt: "2026-12-08T00:00:00.000Z",
  });
});

Deno.test("renderTrackingMarker writes an empty recheck for a null recheckAt", () => {
  const rendered = renderTrackingMarker({
    dependencyKey: "npm:lodash",
    aliases: ["CVE-2026-1234"],
    state: "actionable",
    firstSeen: FIRST_SEEN,
    recheckAt: null,
  });
  assert(rendered.includes('recheck="" -->'));
  assertEquals(parseTrackingMarker(rendered)?.recheckAt, null);
});

Deno.test("parseTrackingMarker ignores a marker quoted on a later line", () => {
  assertEquals(parseTrackingMarker(`Intro text\n${MARKER}`), null);
});

Deno.test("parseTrackingMarker rejects an invalid alias", () => {
  const rendered = MARKER.replace(
    "GHSA-7p2c-4hm3-jw9x",
    "GHSA-7p2c-4hm3-jw9x,NOT-AN-ID",
  );
  assertEquals(parseTrackingMarker(rendered), null);
});

Deno.test("parseTrackingMarker rejects an empty aliases attribute", () => {
  assertEquals(
    parseTrackingMarker(
      MARKER.replace(
        'aliases="CVE-2026-1234,GHSA-7p2c-4hm3-jw9x"',
        'aliases=""',
      ),
    ),
    null,
  );
});

Deno.test("parseTrackingMarker rejects a dependency key containing a space", () => {
  assertEquals(
    parseTrackingMarker(MARKER.replace('key="npm:lodash"', 'key="npm:a b"')),
    null,
  );
});

Deno.test("renderTrackingMarker throws naming a dependency key that would break the comment", () => {
  const hostileKey = 'npm:evil" -->';
  assertThrows(
    () =>
      renderTrackingMarker({
        dependencyKey: hostileKey,
        aliases: ["CVE-2026-1234"],
        state: "deferred",
        firstSeen: FIRST_SEEN,
        recheckAt: null,
      }),
    Error,
    hostileKey,
  );
});

Deno.test("renderTrackingMarker throws on an empty aliases list", () => {
  assertThrows(() =>
    renderTrackingMarker({
      dependencyKey: "npm:lodash",
      aliases: [],
      state: "deferred",
      firstSeen: FIRST_SEEN,
      recheckAt: null,
    })
  );
});

Deno.test("renderTrackingMarker and parseTrackingMarker round-trip a scoped npm key", () => {
  const rendered = renderTrackingMarker({
    dependencyKey: "npm:@scope/pkg",
    aliases: ["CVE-2026-1234"],
    state: "actionable",
    firstSeen: FIRST_SEEN,
    recheckAt: null,
  });
  assertEquals(parseTrackingMarker(rendered)?.dependencyKey, "npm:@scope/pkg");
});

Deno.test("parseTrackingMarker rejects an unknown state", () => {
  assertEquals(
    parseTrackingMarker(MARKER.replace('state="deferred"', 'state="closed"')),
    null,
  );
});

Deno.test("parseTrackingMarker rejects a marker missing an attribute", () => {
  const missing =
    '<!-- vibe-advisory-track key="npm:lodash" aliases="CVE-2026-1234" state="deferred" first-seen="2026-12-01T00:00:00.000Z" -->';
  assertEquals(parseTrackingMarker(missing), null);
});

Deno.test("parseTrackingMarker returns null promptly for a hostile unclosed marker", () => {
  const hostile = `<!-- vibe-advisory-track key="${"a".repeat(50000)}`;
  assertEquals(parseTrackingMarker(hostile), null);
});

Deno.test("reconcileAdvisories updates, not creates, a repeated scan of a tracked advisory", () => {
  const actions = run(complete([LODASH]), [tracked(10)], () => NO_PATCH);
  assertEquals(actions, [
    {
      kind: "update",
      issueNumber: 10,
      group: LODASH,
      state: "deferred",
      recheckAt: WEEK_LATER,
    },
  ]);
});

Deno.test("reconcileAdvisories matches across feeds via a shared alias", () => {
  const actions = run(
    complete([LODASH]),
    [tracked(10, { aliases: ["GHSA-7p2c-4hm3-jw9x"] })],
    () => NO_PATCH,
  );
  assertEquals(
    actions.map((a) => [a.kind, "issueNumber" in a ? a.issueNumber : null]),
    [
      ["update", 10],
    ],
  );
});

Deno.test("reconcileAdvisories creates a deferred record for an unfixable advisory and qualifies the release", () => {
  const scan = complete([LODASH]);
  const actions = run(scan, [], () => NO_PATCH);
  assertEquals(actions, [
    {
      kind: "create",
      group: LODASH,
      state: "deferred",
      recheckAt: WEEK_LATER,
    },
  ]);
});

Deno.test("reconcileAdvisories sets recheckAt to the eligibility date for a too-young fix", () => {
  const actions = run(complete([LODASH]), [], () => TOO_YOUNG);
  assertEquals(actions, [
    {
      kind: "create",
      group: LODASH,
      state: "deferred",
      recheckAt: "2026-12-09T00:00:00.000Z",
    },
  ]);
});

Deno.test("reconcileAdvisories promotes the same issue when a fix becomes available", () => {
  const actions = run(complete([LODASH]), [tracked(10)], () => SUITABLE);
  assertEquals(actions, [{
    kind: "promote",
    issueNumber: 10,
    group: LODASH,
  }]);
});

Deno.test("reconcileAdvisories keeps fixable and unfixable advisories separate in one scan", () => {
  const scan = complete([LODASH, MINIMIST]);
  const suitabilityOf = (g: AdvisoryGroup): FixSuitability =>
    g.dependencyKey === "npm:lodash" ? SUITABLE : NO_PATCH;
  const actions = run(scan, [
    tracked(10),
    tracked(11, { dependencyKey: "npm:minimist", aliases: ["CVE-2026-5555"] }),
  ], suitabilityOf);
  assertEquals(actions, [
    { kind: "promote", issueNumber: 10, group: LODASH },
    {
      kind: "update",
      issueNumber: 11,
      group: MINIMIST,
      state: "deferred",
      recheckAt: WEEK_LATER,
    },
  ]);
});

Deno.test("reconcileAdvisories on a failed feed returns ok:false with no actions", () => {
  const failed: ScanOutcome = { kind: "failed", reason: "GitHub API 503" };
  const result = reconcileAdvisories({
    scan: failed,
    tracked: [tracked(10)],
    suitabilityOf: () => NO_PATCH,
    now: NOW,
    reviewIntervalHours: INTERVAL_HOURS,
  });
  assertEquals(result, { ok: false, reason: "GitHub API 503" });
});

Deno.test("reconcileAdvisories closes a tracked record on an empty complete default-branch scan", () => {
  assertEquals(run(complete([]), [tracked(10)], () => NO_PATCH), [
    { kind: "close-resolved", issueNumber: 10 },
  ]);
});

Deno.test("reconcileAdvisories closes nothing on an empty PR/branch scan", () => {
  assertEquals(run(complete([], false), [tracked(10)], () => NO_PATCH), []);
});

Deno.test("reconcileAdvisories keeps the lowest issue and closes concurrent duplicates", () => {
  const actions = run(
    complete([LODASH]),
    [tracked(12), tracked(10, { aliases: ["GHSA-7p2c-4hm3-jw9x"] })],
    () => NO_PATCH,
  );
  assertEquals(actions, [
    {
      kind: "update",
      issueNumber: 10,
      group: LODASH,
      state: "deferred",
      recheckAt: WEEK_LATER,
    },
    { kind: "close-duplicate", issueNumber: 12, duplicateOf: 10 },
  ]);
});

Deno.test("reconcileAdvisories rejects a non-positive or non-finite review interval", () => {
  for (const reviewIntervalHours of [0, Number.NaN]) {
    assertThrows(() =>
      reconcileAdvisories({
        scan: complete([]),
        tracked: [],
        suitabilityOf: () => NO_PATCH,
        now: NOW,
        reviewIntervalHours,
      })
    );
  }
});

Deno.test("renderTrackingIssueBody withholds inventories in a public repository", () => {
  const body = renderTrackingIssueBody({
    group: LODASH,
    suitability: NO_PATCH,
    state: "deferred",
    firstSeen: FIRST_SEEN,
    recheckAt: WEEK_LATER,
    publicRepository: true,
  });
  assert(body.includes("- Inventories: withheld in a public repository"));
  assert(!body.includes("worker/deno/deno.lock"));
});

Deno.test("renderTrackingIssueBody lists inventories in a private repository", () => {
  const body = renderTrackingIssueBody({
    group: LODASH,
    suitability: NO_PATCH,
    state: "deferred",
    firstSeen: FIRST_SEEN,
    recheckAt: WEEK_LATER,
    publicRepository: false,
  });
  assert(body.includes("- Inventories: worker/deno/deno.lock"));
});

Deno.test("renderTrackingIssueBody renders none for no-patch and unknown for unknown", () => {
  const base = {
    group: LODASH,
    state: "deferred" as const,
    firstSeen: FIRST_SEEN,
    recheckAt: WEEK_LATER,
    publicRepository: false,
  };
  assert(
    renderTrackingIssueBody({ ...base, suitability: NO_PATCH }).includes(
      "- Verified fixed version: none\n",
    ),
  );
  assert(
    renderTrackingIssueBody({ ...base, suitability: UNKNOWN }).includes(
      "- Verified fixed version: unknown\n",
    ),
  );
});

Deno.test("renderTrackingIssueBody describes a too-young candidate and includes the deadline sentence", () => {
  const body = renderTrackingIssueBody({
    group: LODASH,
    suitability: TOO_YOUNG,
    state: "deferred",
    firstSeen: FIRST_SEEN,
    recheckAt: "2026-12-09T00:00:00.000Z",
    publicRepository: false,
  });
  assert(body.includes(
    "- Verified fixed version: none suitable yet (too-young; candidate 4.17.21 published 2026-12-02T00:00:00.000Z, eligible 2026-12-09T00:00:00.000Z)",
  ));
  assert(
    body.includes(
      "per canonical policy — no numerical deadline is defined yet",
    ),
  );
});

Deno.test("renderTrackingIssueBody adds the escalation line for a known-exploited advisory with no fix", () => {
  const body = renderTrackingIssueBody({
    group: { ...LODASH, knownExploited: true },
    suitability: NO_PATCH,
    state: "deferred",
    firstSeen: FIRST_SEEN,
    recheckAt: WEEK_LATER,
    publicRepository: false,
  });
  assert(
    body.includes(
      "Escalation: owner review for mitigation is required even without a suitable fix.",
    ),
  );
});

Deno.test("renderTrackingIssueBody neutralises a marker planted in a source URL", () => {
  const hostile: AdvisoryGroup = {
    ...LODASH,
    sourceUrls: [
      'https://example.test/x <!-- vibe-advisory-track key="npm:evil" aliases="CVE-2026-9999" state="actionable" first-seen="2026-01-01T00:00:00.000Z" recheck="" -->',
    ],
  };
  const body = renderTrackingIssueBody({
    group: hostile,
    suitability: NO_PATCH,
    state: "deferred",
    firstSeen: FIRST_SEEN,
    recheckAt: WEEK_LATER,
    publicRepository: false,
  });
  assertEquals(body.split("<!-- vibe-advisory-track").length - 1, 1);
  assertEquals(parseTrackingMarker(body)?.dependencyKey, "npm:lodash");
});

const found = (
  group: AdvisoryGroup,
  suitability: FixSuitability,
): ExposureFinding => ({ group, suitability });
const done = (...findings: ExposureFinding[]): QualificationScan => ({
  kind: "complete",
  findings,
});
const LODASH_LABEL = "npm:lodash (CVE-2026-1234, GHSA-7p2c-4hm3-jw9x)";
const LODASH_RISK = {
  dependencyKey: "npm:lodash",
  aliases: ["CVE-2026-1234", "GHSA-7p2c-4hm3-jw9x"],
  resolvedVersions: ["4.17.20"],
  inventories: ["worker/deno/deno.lock"],
  suitability: NO_PATCH,
};

Deno.test("qualifyMergeCandidate passes unchanged unfixable exposure and reports it as a tracked risk", () => {
  assertEquals(
    qualifyMergeCandidate({
      base: done(found(LODASH, NO_PATCH)),
      candidate: done(found(LODASH, NO_PATCH)),
    }),
    { verdict: "pass", trackedRisks: [LODASH_RISK] },
  );
});

Deno.test("qualifyMergeCandidate fails the same advisory on a new resolved version", () => {
  const moved: AdvisoryGroup = { ...LODASH, resolvedVersions: ["4.17.19"] };
  assertEquals(
    qualifyMergeCandidate({
      base: done(found(LODASH, NO_PATCH)),
      candidate: done(found(moved, NO_PATCH)),
    }),
    {
      verdict: "fail",
      reasons: [
        `new or increased exposure for ${LODASH_LABEL}: 4.17.19 not on the base`,
      ],
      trackedRisks: [],
    },
  );
});

Deno.test("qualifyMergeCandidate fails the same advisory in a new inventory", () => {
  const spread: AdvisoryGroup = {
    ...LODASH,
    inventories: ["worker/deno/deno.lock", "other/deno.lock"],
  };
  const result = qualifyMergeCandidate({
    base: done(found(LODASH, NO_PATCH)),
    candidate: done(found(spread, NO_PATCH)),
  });
  assertEquals(result, {
    verdict: "fail",
    reasons: [
      `new or increased exposure for ${LODASH_LABEL}: 4.17.20 not on the base`,
    ],
    trackedRisks: [],
  });
});

Deno.test("qualifyMergeCandidate fails an advisory absent from the base", () => {
  assertEquals(
    qualifyMergeCandidate({
      base: done(found(MINIMIST, NO_PATCH)),
      candidate: done(found(LODASH, NO_PATCH)),
    }),
    {
      verdict: "fail",
      reasons: [
        `new or increased exposure for ${LODASH_LABEL}: 4.17.20 not on the base`,
      ],
      trackedRisks: [],
    },
  );
});

Deno.test("qualifyMergeCandidate passes a suitable fix on unchanged exposure as a not-yet-due tracked risk", () => {
  assertEquals(
    qualifyMergeCandidate({
      base: done(found(LODASH, SUITABLE)),
      candidate: done(found(LODASH, SUITABLE)),
    }),
    {
      verdict: "pass",
      trackedRisks: [{ ...LODASH_RISK, suitability: SUITABLE }],
    },
  );
});

Deno.test("qualifyMergeCandidate fails a suitable fix on new exposure as new exposure", () => {
  assertEquals(
    qualifyMergeCandidate({
      base: done(found(MINIMIST, NO_PATCH)),
      candidate: done(found(LODASH, SUITABLE)),
    }),
    {
      verdict: "fail",
      reasons: [
        `new or increased exposure for ${LODASH_LABEL}: 4.17.20 not on the base`,
      ],
      trackedRisks: [],
    },
  );
});

Deno.test("qualifyMergeCandidate fails an unknown fix status", () => {
  assertEquals(
    qualifyMergeCandidate({
      base: done(found(LODASH, NO_PATCH)),
      candidate: done(found(LODASH, UNKNOWN)),
    }),
    {
      verdict: "fail",
      reasons: [`unknown fix status for ${LODASH_LABEL}: registry unreachable`],
      trackedRisks: [],
    },
  );
});

Deno.test("qualifyMergeCandidate fails when the base scan failed", () => {
  assertEquals(
    qualifyMergeCandidate({
      base: { kind: "failed", reason: "OSV 503" },
      candidate: done(),
    }),
    {
      verdict: "fail",
      reasons: ["base advisory scan failed: OSV 503"],
      trackedRisks: [],
    },
  );
});

Deno.test("qualifyMergeCandidate fails when the candidate scan failed, and names both when both failed", () => {
  assertEquals(
    qualifyMergeCandidate({
      base: done(),
      candidate: { kind: "failed", reason: "timeout" },
    }),
    {
      verdict: "fail",
      reasons: ["candidate advisory scan failed: timeout"],
      trackedRisks: [],
    },
  );
  assertEquals(
    qualifyMergeCandidate({
      base: { kind: "failed", reason: "a" },
      candidate: { kind: "failed", reason: "b" },
    }),
    {
      verdict: "fail",
      reasons: [
        "base advisory scan failed: a",
        "candidate advisory scan failed: b",
      ],
      trackedRisks: [],
    },
  );
});

Deno.test("qualifyMergeCandidate passes mixed fixable and unfixable unchanged exposure and lists both as tracked risks", () => {
  const minimistRisk = {
    dependencyKey: "npm:minimist",
    aliases: ["CVE-2026-5555"],
    resolvedVersions: ["1.2.5"],
    inventories: ["worker/deno/deno.lock"],
    suitability: NO_PATCH,
  };
  assertEquals(
    qualifyMergeCandidate({
      base: done(found(LODASH, NO_PATCH), found(MINIMIST, NO_PATCH)),
      candidate: done(found(LODASH, SUITABLE), found(MINIMIST, NO_PATCH)),
    }),
    {
      verdict: "pass",
      trackedRisks: [
        { ...LODASH_RISK, suitability: SUITABLE },
        minimistRisk,
      ],
    },
  );
});

Deno.test("qualifyMergeCandidate passes an empty candidate with no tracked risks", () => {
  assertEquals(
    qualifyMergeCandidate({ base: done(), candidate: done() }),
    { verdict: "pass", trackedRisks: [] },
  );
});

Deno.test("qualifyMergeCandidate passes when the PR removes a base finding", () => {
  assertEquals(
    qualifyMergeCandidate({
      base: done(found(LODASH, NO_PATCH)),
      candidate: done(),
    }),
    { verdict: "pass", trackedRisks: [] },
  );
});

Deno.test("qualifyMergeCandidate treats a shared alias across feeds as unchanged", () => {
  const baseGhsa: AdvisoryGroup = {
    ...LODASH,
    aliases: ["GHSA-7p2c-4hm3-jw9x"],
  };
  const candidateCve: AdvisoryGroup = {
    ...LODASH,
    aliases: ["CVE-2026-1234", "GHSA-7p2c-4hm3-jw9x"],
    sources: ["osv"],
  };
  assertEquals(
    qualifyMergeCandidate({
      base: done(found(baseGhsa, NO_PATCH)),
      candidate: done(found(candidateCve, NO_PATCH)),
    }),
    { verdict: "pass", trackedRisks: [LODASH_RISK] },
  );
});

Deno.test("mergeExposureFindings merges inventories of a shared advisory into one finding", () => {
  const a: ExposureFinding = {
    group: {
      ...LODASH,
      aliases: ["CVE-2026-1234"],
      inventories: ["b/deno.lock"],
      resolvedVersions: ["4.17.20"],
      severity: "low",
      sources: ["osv"],
      sourceUrls: ["https://osv.dev/x"],
    },
    suitability: NO_PATCH,
  };
  const b: ExposureFinding = {
    group: {
      ...LODASH,
      aliases: ["CVE-2026-1234", "GHSA-7p2c-4hm3-jw9x"],
      inventories: ["a/deno.lock"],
      resolvedVersions: ["4.17.19"],
      severity: "critical",
      knownExploited: true,
    },
    suitability: SUITABLE,
  };
  const other: ExposureFinding = {
    group: MINIMIST,
    suitability: NO_PATCH,
  };
  assertEquals(mergeExposureFindings([a, other, b]), [
    {
      group: {
        dependencyKey: "npm:lodash",
        aliases: ["CVE-2026-1234", "GHSA-7p2c-4hm3-jw9x"],
        resolvedVersions: ["4.17.19", "4.17.20"],
        inventories: ["a/deno.lock", "b/deno.lock"],
        severity: "critical",
        sourceUrls: [
          "https://github.com/advisories/GHSA-7p2c-4hm3-jw9x",
          "https://osv.dev/x",
        ],
        sources: ["github-advisory", "osv"],
        knownExploited: true,
      },
      suitability: SUITABLE,
    },
    other,
  ]);
});

Deno.test("mergeExposureFindings lets unknown win over suitable and keeps the first no-suitable-fix", () => {
  const f = (suitability: FixSuitability): ExposureFinding => ({
    group: LODASH,
    suitability,
  });
  assertEquals(
    mergeExposureFindings([f(NO_PATCH), f(SUITABLE), f(UNKNOWN)])[0]!
      .suitability,
    UNKNOWN,
  );
  assertEquals(
    mergeExposureFindings([f(TOO_YOUNG), f(NO_PATCH)])[0]!.suitability,
    TOO_YOUNG,
  );
  assertEquals(mergeExposureFindings([]), []);
});

Deno.test("inventory-scoped markers round-trip while legacy markers remain readable", () => {
  const legacy = parseTrackingMarker(MARKER)!;
  const scoped = { ...legacy, coverage: ["b".repeat(64)] };
  assertEquals(parseTrackingMarker(renderTrackingMarker(scoped)), scoped);
  assertEquals(legacy.coverage, undefined);
  const hostile = MARKER.replace(
    " -->",
    ` coverage="${"a".repeat(100_000)}!" -->`,
  );
  assertEquals(parseTrackingMarker(hostile), null);
});

Deno.test("a complete scan cannot resolve an issue from a different inventory scope", () => {
  assertEquals(
    run(
      complete([]),
      [tracked(10, { coverage: ["b".repeat(64)] })],
      () => NO_PATCH,
    ),
    [],
  );
  assertEquals(
    run(complete([]), [tracked(10, { coverage: undefined })], () => NO_PATCH),
    [],
  );
  assertEquals(run(complete([]), [tracked(10)], () => NO_PATCH), [{
    kind: "close-resolved",
    issueNumber: 10,
  }]);
});

Deno.test("a partial inventory cannot discard a broader duplicate's coverage", () => {
  const narrower = tracked(7);
  const broader = tracked(9, { coverage: ["a".repeat(64), "b".repeat(64)] });
  assertEquals(
    run(complete([LODASH]), [narrower, broader], () => NO_PATCH),
    [],
  );
  const full = {
    ...complete([LODASH]),
    coverage: ["a".repeat(64), "b".repeat(64)],
  };
  assertEquals(
    run(full, [narrower, broader], () => NO_PATCH).map((a) => a.kind),
    ["update", "close-duplicate"],
  );
});

Deno.test("the writer refuses a marker the reader cannot consume", () => {
  const valid = {
    dependencyKey: "npm:lodash",
    aliases: ["CVE-2026-1234"],
    state: "deferred" as const,
    firstSeen: FIRST_SEEN,
    recheckAt: null,
  };
  assertThrows(
    () => renderTrackingMarker({ ...valid, aliases: ["NOT-AN-ID"] }),
    Error,
    "tracking marker contains invalid or oversized fields",
  );
  assertEquals(parseTrackingMarker(renderTrackingMarker(valid)), valid);
  assertThrows(
    () =>
      renderTrackingMarker({
        ...valid,
        coverage: Array.from(
          { length: 253 },
          (_, i) => i.toString(16).padStart(64, "0"),
        ),
      }),
    Error,
    "tracking marker contains invalid or oversized fields",
  );
});
