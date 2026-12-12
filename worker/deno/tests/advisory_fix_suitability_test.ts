/**
 * Tests for advisory_fix_suitability.ts — suitable-fix selection under the
 * repository's minimum dependency age (Issue #5717).
 *
 * Covers: too-young patches with eligibleAt, the age threshold crossing,
 * older eligible patches beating too-young newer ones, newest-of-eligible,
 * incompatible, no-patch and unknown outcomes, missing publication dates,
 * the no-minimum case, and the negative-minimum guard.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  assessFixSuitability,
  type FixSuitability,
  type SuitabilityInput,
} from "../lib/advisory_fix_suitability.ts";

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

Deno.test("a 0-hour minimum, as an emergency exclude gives, never makes an incompatible patch suitable", () => {
  assertEquals(
    assessFixSuitability(
      input({
        minimumAgeHours: 0,
        candidates: [{
          version: "2.0.0",
          publishedAt: "2026-12-02T00:00:00Z",
          compatible: false,
        }],
      }),
    ),
    {
      kind: "no-suitable-fix",
      reason: "incompatible",
      candidate: "2.0.0",
      candidatePublishedAt: "2026-12-02T00:00:00Z",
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

Deno.test("a negative minimum age throws", () => {
  assertThrows(
    () => assessFixSuitability(input({ minimumAgeHours: -1 })),
    Error,
  );
});

Deno.test("a too-young advisory-named fix is suitable as a security fix; the quarantine does not hold back a CVE fix", () => {
  assertEquals(
    assessFixSuitability(
      input({ candidates: [youngPatch], advisoryFixes: true }),
    ),
    {
      kind: "suitable",
      version: "1.2.4",
      publishedAt: "2026-12-02T00:00:00Z",
      via: "security-fix",
    },
  );
});

Deno.test("an aged advisory-named fix is still preferred over a younger one", () => {
  const older = {
    version: "1.2.3",
    publishedAt: "2026-11-01T00:00:00Z",
    compatible: true,
  };
  assertEquals(
    assessFixSuitability(
      input({ candidates: [youngPatch, older], advisoryFixes: true }),
    ),
    {
      kind: "suitable",
      version: "1.2.3",
      publishedAt: "2026-11-01T00:00:00Z",
      via: "age-eligible",
    },
  );
});

Deno.test("a too-young incompatible advisory fix is never adopted as a security fix", () => {
  assertEquals(
    assessFixSuitability(
      input({
        candidates: [{ ...youngPatch, version: "2.0.0", compatible: false }],
        advisoryFixes: true,
      }),
    ).kind,
    "no-suitable-fix",
  );
});
