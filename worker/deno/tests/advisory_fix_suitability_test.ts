/**
 * Tests for advisory_fix_suitability.ts — suitable-fix selection under the
 * repository's minimum dependency age (Issue #5717).
 *
 * Covers: too-young patches with eligibleAt, the age threshold crossing,
 * older eligible patches beating too-young newer ones, newest-of-eligible,
 * incompatible, no-patch and unknown outcomes, missing publication dates,
 * the no-minimum case, authorised exceptions and their negatives, and the
 * negative-minimum guard.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  assessFixSuitability,
  type FixSuitability,
  type SuitabilityInput,
} from "../lib/advisory_fix_suitability.ts";
import { parseSemver } from "../lib/osv_advisory_scan.ts";

function input(over: Partial<SuitabilityInput>): SuitabilityInput {
  return {
    dependencyKey: "npm:left-pad",
    patchStatus: "patched",
    candidates: [],
    minimumAgeHours: 72,
    now: new Date("2026-12-03T00:00:00Z"),
    ...over,
  };
}

Deno.test("the existing semver API rejects hostile numeric and prerelease tails", () => {
  assertEquals(parseSemver(`${"9".repeat(100000)}!`), null);
  assertEquals(parseSemver(`1.2.3-${"a".repeat(100000)}!`), null);
  assertEquals(parseSemver("1.2.3-rc.1"), {
    major: 1,
    minor: 2,
    patch: 3,
    pre: ["rc", "1"],
  });
});

const youngPatch = {
  version: "1.2.4",
  publishedAt: "2026-12-02T00:00:00Z",
  compatible: true,
};

const youngSuitabilityResult: FixSuitability = {
  kind: "no-suitable-fix",
  reason: "too-young",
  candidate: "1.2.4",
  candidatePublishedAt: "2026-12-02T00:00:00Z",
  eligibleAt: "2026-12-05T00:00:00.000Z",
};

Deno.test("a too-young patch is no-suitable-fix with eligibleAt", () => {
  assertEquals(
    assessFixSuitability(input({ candidates: [youngPatch] })),
    youngSuitabilityResult,
  );
});

Deno.test("the same patch flips to suitable exactly at the age threshold", () => {
  const aged = [{
    version: "1.2.4",
    publishedAt: "2026-11-30T00:00:00Z",
    compatible: true,
  }];
  assertEquals(
    assessFixSuitability(
      input({ candidates: aged, now: new Date("2026-12-02T23:59:59Z") }),
    ),
    {
      kind: "no-suitable-fix",
      reason: "too-young",
      candidate: "1.2.4",
      candidatePublishedAt: "2026-11-30T00:00:00Z",
      eligibleAt: "2026-12-03T00:00:00.000Z",
    },
  );
  assertEquals(
    assessFixSuitability(
      input({ candidates: aged, now: new Date("2026-12-03T00:00:00Z") }),
    ),
    {
      kind: "suitable",
      version: "1.2.4",
      publishedAt: "2026-11-30T00:00:00Z",
      via: "age-eligible",
    },
  );
});

Deno.test("an older eligible patch is chosen over a too-young newer one", () => {
  const older = {
    version: "1.2.3",
    publishedAt: "2026-11-01T00:00:00Z",
    compatible: true,
  };
  assertEquals(
    assessFixSuitability(input({ candidates: [youngPatch, older] })),
    {
      kind: "suitable",
      version: "1.2.3",
      publishedAt: "2026-11-01T00:00:00Z",
      via: "age-eligible",
    },
  );
});

Deno.test("the newest of two eligible patches is chosen", () => {
  const a = {
    version: "1.2.3",
    publishedAt: "2026-11-01T00:00:00Z",
    compatible: true,
  };
  const b = {
    version: "1.2.5",
    publishedAt: "2026-11-20T00:00:00Z",
    compatible: true,
  };
  assertEquals(
    assessFixSuitability(input({ candidates: [a, b] })),
    {
      kind: "suitable",
      version: "1.2.5",
      publishedAt: "2026-11-20T00:00:00Z",
      via: "age-eligible",
    },
  );
});

Deno.test("an incompatible patch is no-suitable-fix/incompatible", () => {
  const major = {
    version: "2.0.0",
    publishedAt: "2026-11-01T00:00:00Z",
    compatible: false,
  };
  assertEquals(
    assessFixSuitability(input({ candidates: [major] })),
    {
      kind: "no-suitable-fix",
      reason: "incompatible",
      candidate: "2.0.0",
      candidatePublishedAt: "2026-11-01T00:00:00Z",
      eligibleAt: null,
    },
  );
});

Deno.test("no patch is no-suitable-fix/no-patch with nulls", () => {
  assertEquals(
    assessFixSuitability(input({ patchStatus: "no-patch" })),
    {
      kind: "no-suitable-fix",
      reason: "no-patch",
      candidate: null,
      candidatePublishedAt: null,
      eligibleAt: null,
    },
  );
});

Deno.test("an unknown patch status is unknown", () => {
  assertEquals(
    assessFixSuitability(input({ patchStatus: "unknown" })).kind,
    "unknown",
  );
});

Deno.test("a patched status with no candidates is unknown", () => {
  assertEquals(
    assessFixSuitability(input({ patchStatus: "patched" })).kind,
    "unknown",
  );
});

Deno.test("a missing publishedAt under a minimum is unknown, not no-fix", () => {
  const undated = { version: "1.2.4", publishedAt: null, compatible: true };
  const result = assessFixSuitability(input({ candidates: [undated] }));
  assertEquals(result.kind, "unknown");
  assert(result.kind === "unknown" && result.reason.includes("1.2.4"));
});

Deno.test("no minimum makes a fresh patch suitable", () => {
  assertEquals(
    assessFixSuitability(
      input({ candidates: [youngPatch], minimumAgeHours: null }),
    ),
    {
      kind: "suitable",
      version: "1.2.4",
      publishedAt: "2026-12-02T00:00:00Z",
      via: "age-eligible",
    },
  );
});

Deno.test("an authorised exception makes a too-young patch suitable", () => {
  const exception = {
    scope: "npm:left-pad",
    version: "1.2.4",
    authorisedBy: "security-lead",
    evidenceUrl: "https://example.test/advisory/1",
  };
  assertEquals(
    assessFixSuitability(input({ candidates: [youngPatch], exception })),
    {
      kind: "suitable",
      version: "1.2.4",
      publishedAt: "2026-12-02T00:00:00Z",
      via: "authorised-exception",
    },
  );
});

Deno.test("an emergency exception authorises only the approved package version", () => {
  const exception = {
    scope: "npm:left-pad",
    version: "1.2.4",
    authorisedBy: "security-lead",
    evidenceUrl: "https://example.test/approval",
  };
  const result = assessFixSuitability(
    input({
      exception,
      candidates: [youngPatch, { ...youngPatch, version: "1.3.0" }],
    }),
  );
  assertEquals(result, {
    kind: "suitable",
    version: "1.2.4",
    publishedAt: youngPatch.publishedAt,
    via: "authorised-exception",
  });
  assertEquals(
    assessFixSuitability(
      input({
        exception: { ...exception, version: "1.2.3" },
        candidates: [youngPatch],
      }),
    ),
    youngSuitabilityResult,
  );
});

Deno.test("an exception for another scope or non-https evidence is ignored", () => {
  const otherScope = {
    scope: "npm:other-pkg",
    version: "1.2.4",
    authorisedBy: "security-lead",
    evidenceUrl: "https://example.test/advisory/1",
  };
  const httpEvidence = {
    scope: "npm:left-pad",
    version: "1.2.4",
    authorisedBy: "security-lead",
    evidenceUrl: "http://example.test/advisory/1",
  };
  assertEquals(
    assessFixSuitability(
      input({ candidates: [youngPatch], exception: otherScope }),
    ),
    youngSuitabilityResult,
  );
  assertEquals(
    assessFixSuitability(
      input({ candidates: [youngPatch], exception: httpEvidence }),
    ),
    youngSuitabilityResult,
  );
});

Deno.test("an exception never makes an incompatible patch suitable", () => {
  const exception = {
    scope: "npm:left-pad",
    version: "2.0.0",
    authorisedBy: "security-lead",
    evidenceUrl: "https://example.test/advisory/1",
  };
  const major = {
    version: "2.0.0",
    publishedAt: "2026-12-02T00:00:00Z",
    compatible: false,
  };
  assertEquals(
    assessFixSuitability(input({ candidates: [major], exception })),
    {
      kind: "no-suitable-fix",
      reason: "incompatible",
      candidate: "2.0.0",
      candidatePublishedAt: "2026-12-02T00:00:00Z",
      eligibleAt: null,
    },
  );
  assertEquals(
    assessFixSuitability(
      input({ candidates: [{ ...major, compatible: true }], exception }),
    ),
    {
      kind: "suitable",
      version: "2.0.0",
      publishedAt: "2026-12-02T00:00:00Z",
      via: "authorised-exception",
    },
  );
});

Deno.test("a negative minimum age throws", () => {
  assertThrows(
    () => assessFixSuitability(input({ minimumAgeHours: -1 })),
    Error,
  );
});

Deno.test("eligible patches are ordered by version when a backport was published later", () => {
  assertEquals(
    assessFixSuitability(input({
      candidates: [
        {
          version: "1.3.0",
          publishedAt: "2026-11-01T00:00:00Z",
          compatible: true,
        },
        {
          version: "1.2.6",
          publishedAt: "2026-11-20T00:00:00Z",
          compatible: true,
        },
      ],
    })),
    {
      kind: "suitable",
      version: "1.3.0",
      publishedAt: "2026-11-01T00:00:00Z",
      via: "age-eligible",
    },
  );
});

Deno.test("unknown publication dates cannot qualify even without an age floor", () => {
  assertEquals(
    assessFixSuitability(input({
      minimumAgeHours: 0,
      candidates: [
        { version: "1.2.4", publishedAt: null, compatible: true },
      ],
    })),
    {
      kind: "unknown",
      reason: "compatibility or publication date unknown for 1.2.4",
    },
  );
  assertEquals(
    assessFixSuitability(input({
      minimumAgeHours: 0,
      candidates: [
        {
          version: "1.2.4",
          publishedAt: "2026-11-01T00:00:00Z",
          compatible: true,
        },
      ],
    })),
    {
      kind: "suitable",
      version: "1.2.4",
      publishedAt: "2026-11-01T00:00:00Z",
      via: "age-eligible",
    },
  );
});

Deno.test("an exception cannot authorise an unpublished candidate", () => {
  const exception = {
    scope: "npm:left-pad",
    version: "1.2.4",
    authorisedBy: "maintainer",
    evidenceUrl: "https://example.test/approval",
  };
  assertEquals(
    assessFixSuitability(input({
      exception,
      candidates: [
        {
          version: "1.2.4",
          publishedAt: "2026-12-04T00:00:00Z",
          compatible: true,
        },
      ],
    })),
    {
      kind: "unknown",
      reason: "compatibility or publication date unknown for 1.2.4",
    },
  );
});
