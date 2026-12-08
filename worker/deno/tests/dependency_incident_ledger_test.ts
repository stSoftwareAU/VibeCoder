/**
 * Tests for the dependency-age incident ledger (Issue #5751).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  dependencyAgeSignalFingerprint,
  findOpenDependencyIncident,
  MAX_INCIDENT_HORIZON_MS,
  parseDependencyAgeEligibility,
  parseDependencyAgeVerdict,
  recordDependencyIncident,
} from "../lib/dependency_incident_ledger.ts";
import type { Logger } from "../types.ts";

const NOW = Date.parse("2026-12-04T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const FULL = "left-pad 2.0.0; eligible alternatives exhausted; " +
  "earliest eligibility 2026-12-06T00:00:00Z";

function verdict(dependency = "left-pad", eligibleAt = "2026-12-06T00:00:00Z") {
  const parsed = parseDependencyAgeVerdict(
    `${dependency} 2.0.0; eligible alternatives exhausted; ` +
      `earliest eligibility ${eligibleAt}`,
  );
  assert(parsed !== null);
  return parsed;
}

/** A real pnpm 10 age-failure line, as GitHub Actions logs it. */
function signal(
  dependency = "left-pad",
  age = "5 hours ago",
  stamp = "2026-12-04T00:00:01.0000000Z",
): string {
  return `${stamp} ##[error]ERR_PNPM_NO_MATURE_MATCHING_VERSION  Version 2.0.0 ` +
    `(released ${age}) of ${dependency} does not meet the minimumReleaseAge constraint`;
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("parseDependencyAgeVerdict accepts a full verdict", () => {
  const parsed = parseDependencyAgeVerdict(FULL);
  assertEquals(parsed?.dependency, "left-pad");
  assertEquals(parsed?.version, "2.0.0");
  assertEquals(parsed?.eligibleAt, "2026-12-06T00:00:00Z");
  assertEquals(
    parseDependencyAgeVerdict(
      "@scope/pkg v1.2.3, is young; ELIGIBLE ALTERNATIVES EXHAUSTED; " +
        "Earliest Eligibility 2026-12-06T00:00:00.500Z",
    )?.dependency,
    "@scope/pkg",
  );
});

Deno.test("parseDependencyAgeVerdict rejects incomplete or malformed verdicts", () => {
  assertEquals(parseDependencyAgeVerdict(undefined), null);
  assertEquals(
    parseDependencyAgeVerdict(
      "left-pad 2.0.0; earliest eligibility 2026-12-06T00:00:00Z",
    ),
    null,
    "alternatives not declared exhausted",
  );
  assertEquals(
    parseDependencyAgeVerdict(
      "left-pad 2.0.0; eligible alternatives exhausted;",
    ),
    null,
    "no date",
  );
  assertEquals(
    parseDependencyAgeVerdict(
      "left-pad 2.0.0; eligible alternatives exhausted; " +
        "earliest eligibility 2026-13-45T99:99:99Z",
    ),
    null,
    "invalid date",
  );
  assertEquals(
    parseDependencyAgeVerdict(
      "!!bad 2.0.0; eligible alternatives exhausted; " +
        "earliest eligibility 2026-12-06T00:00:00Z",
    ),
    null,
    "bad name",
  );
  assertEquals(
    parseDependencyAgeVerdict(
      "left-pad latest; eligible alternatives exhausted; " +
        "earliest eligibility 2026-12-06T00:00:00Z",
    ),
    null,
    "bad version",
  );
});

Deno.test("parseDependencyAgeVerdict stays fast on hostile input", () => {
  const long = "a".repeat(200_000);
  // Exhausted-marker regex: near-misses repeated.
  assertEquals(
    parseDependencyAgeVerdict("; eligible alternatives exhausted".repeat(5000)),
    null,
  );
  // Date regex: many near-miss prefixes with no valid date.
  assertEquals(
    parseDependencyAgeVerdict(
      "; eligible alternatives exhausted; " +
        "earliest eligibility 2026-12-06T00:00:0".repeat(5000),
    ),
    null,
  );
  // Name regex: an over-long name is rejected.
  assertEquals(
    parseDependencyAgeVerdict(
      `${long} 2.0.0; eligible alternatives exhausted; ` +
        "earliest eligibility 2026-12-06T00:00:00Z",
    ),
    null,
  );
  // Version regex: a long near-valid version under the detail bound reaches
  // the VERSION pattern and is rejected by result.
  assertEquals(
    parseDependencyAgeVerdict(
      "left-pad " + "1".repeat(3000) + "!" +
        "; eligible alternatives exhausted; earliest eligibility " +
        "2026-12-10T00:00:00Z",
    ),
    null,
  );
});

Deno.test("recordDependencyIncident records, reuses and refuses", async () => {
  await withDir(async (dir) => {
    const stateDir = `${dir}/nested/state`;
    assertEquals(
      await recordDependencyIncident(
        stateDir,
        "org/repo",
        verdict(),
        7,
        signal(),
        NOW,
      ),
      "recorded",
    );
    assertEquals(
      await recordDependencyIncident(
        stateDir,
        "org/repo",
        verdict("left-pad", "2026-12-08T00:00:00Z"),
        8,
        signal(),
        NOW,
      ),
      "already-open",
    );
    const stored = JSON.parse(
      await Deno.readTextFile(`${stateDir}/dependency-incidents.json`),
    );
    assertEquals(stored.length, 1);
    assertEquals(stored[0].firstPr, 7);
    assertEquals(stored[0].eligibleAt, "2026-12-06T00:00:00Z");
  });
  await withDir(async (dir) => {
    assertEquals(
      await recordDependencyIncident(
        dir,
        "org/repo",
        verdict("left-pad", "2026-12-03T00:00:00Z"),
        1,
        signal(),
        NOW,
      ),
      "refused",
    );
    const far = new Date(NOW + MAX_INCIDENT_HORIZON_MS + DAY).toISOString()
      .replace(/\.\d{3}Z$/, "Z");
    assertEquals(
      await recordDependencyIncident(
        dir,
        "org/repo",
        verdict("left-pad", far),
        1,
        signal(),
        NOW,
      ),
      "refused",
    );
    let exists = true;
    try {
      await Deno.stat(`${dir}/dependency-incidents.json`);
    } catch {
      exists = false;
    }
    assertEquals(exists, false, "a refusal writes nothing");
  });
});

Deno.test("findOpenDependencyIncident matches whole tokens within one repo", async () => {
  await withDir(async (dir) => {
    await recordDependencyIncident(
      dir,
      "org/repo",
      verdict("serde"),
      1,
      signal("serde"),
      NOW,
    );
    await recordDependencyIncident(
      dir,
      "org/repo",
      verdict("pin-project"),
      1,
      signal("pin-project"),
      NOW,
    );
    // Fingerprint-equal entries for the negative lookups, so only the whole-token rule can refuse them.
    await recordDependencyIncident(
      dir,
      "org/repo",
      verdict("serde"),
      1,
      signal("serde_json"),
      NOW,
    );
    await recordDependencyIncident(
      dir,
      "org/repo",
      verdict("pin-project"),
      1,
      signal("pin-project-lite"),
      NOW,
    );
    // Each spelling the lookups below use is its own recorded failure text.
    for (
      const [name, text] of [
        ["serde", signal("`serde`")],
        ["pin-project", signal("pin-project@0.4.0")],
      ] as const
    ) {
      await recordDependencyIncident(
        dir,
        "org/repo",
        verdict(name),
        1,
        text,
        NOW,
      );
    }
    const find = (repo: string, text: string) =>
      findOpenDependencyIncident(dir, repo, text, NOW);
    assertEquals(
      (await find("org/repo", signal("SERDE")))?.dependency,
      "serde",
    );
    assertEquals(
      (await find("org/repo", signal("`serde`")))?.dependency,
      "serde",
    );
    assertEquals(await find("org/repo", signal("serde_json")), null);
    assertEquals(await find("org/repo", signal("pin-project-lite")), null);
    assertEquals(
      (await find("org/repo", signal("pin-project@0.4.0")))?.dependency,
      "pin-project",
    );
    assertEquals(await find("org/other", signal("serde")), null);
  });
});

Deno.test("findOpenDependencyIncident prunes expired entries", async () => {
  await withDir(async (dir) => {
    await recordDependencyIncident(
      dir,
      "org/repo",
      verdict(),
      1,
      signal(),
      NOW,
    );
    const later = Date.parse("2026-12-06T00:00:01Z");
    assertEquals(
      await findOpenDependencyIncident(dir, "org/repo", signal(), later),
      null,
    );
    const stored = JSON.parse(
      await Deno.readTextFile(`${dir}/dependency-incidents.json`),
    );
    assertEquals(stored, []);
  });
});

Deno.test("recordDependencyIncident warns before replacing a corrupt ledger", async () => {
  await withDir(async (dir) => {
    await Deno.writeTextFile(`${dir}/dependency-incidents.json`, "{not json");
    const warnings: string[] = [];
    const logger = {
      warn: (message: string) => warnings.push(message),
    } as unknown as Logger;
    assertEquals(
      await recordDependencyIncident(
        dir,
        "org/repo",
        verdict(),
        7,
        signal(),
        NOW,
        logger,
      ),
      "recorded",
    );
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "replacing");
  });
});

Deno.test("findOpenDependencyIncident treats a missing file as no incident", async () => {
  await withDir(async (dir) => {
    assertEquals(
      await findOpenDependencyIncident(dir, "org/repo", "left-pad", NOW),
      null,
    );
  });
});

Deno.test("findOpenDependencyIncident returns null and warns on a corrupt ledger", async () => {
  await withDir(async (dir) => {
    await Deno.writeTextFile(`${dir}/dependency-incidents.json`, "{not json");
    const warnings: string[] = [];
    const fields: Array<Record<string, unknown> | undefined> = [];
    const logger = {
      warn: (message: string, f?: Record<string, unknown>) => {
        warnings.push(message);
        fields.push(f);
      },
    } as unknown as Logger;
    assertEquals(
      await findOpenDependencyIncident(
        dir,
        "org/repo",
        "left-pad",
        NOW,
        logger,
      ),
      null,
    );
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "ledger unreadable");
    assertStringIncludes(String(fields[0]?.reason), "JSON");
  });
});

Deno.test("parseDependencyAgeEligibility needs only a dated, exhausted verdict", () => {
  const tail = "; eligible alternatives exhausted; " +
    "earliest eligibility 2099-01-01T00:00:00Z";
  for (const lead of ["left-pad@2.0.0", "serde ^1.0", "the newest is young"]) {
    assertEquals(
      parseDependencyAgeEligibility(lead + tail),
      "2099-01-01T00:00:00Z",
    );
    assertEquals(parseDependencyAgeVerdict(lead + tail), null);
  }
  assertEquals(
    parseDependencyAgeEligibility(
      "left-pad 2.0.0; earliest eligibility 2099-01-01T00:00:00Z",
    ),
    null,
  );
  assertEquals(parseDependencyAgeEligibility(undefined), null);
});

Deno.test("a repeat of the same failure stands down despite timestamp and relative age", async () => {
  await withDir(async (dir) => {
    await recordDependencyIncident(
      dir,
      "org/repo",
      verdict(),
      1,
      signal("left-pad", "5 hours ago"),
      NOW,
    );
    const later = signal(
      "left-pad",
      "2 days ago",
      "2026-12-05T09:30:12.1234567Z",
    )
      .replace("##[error]", "");
    const found = await findOpenDependencyIncident(dir, "org/repo", later, NOW);
    assertEquals(found?.dependency, "left-pad");
    assertEquals(found?.signalFingerprint?.length, 64);
  });
});

Deno.test("a changed constraint is rechecked and may record its own incident", async () => {
  await withDir(async (dir) => {
    const line = (range: string) =>
      "2026-12-04T00:00:01.0000000Z ##[error]ERR_PNPM_NO_MATURE_MATCHING_VERSION  " +
      `No matching version found for left-pad@${range} while fetching it from ` +
      "https://registry.npmjs.org/";
    assertEquals(
      await recordDependencyIncident(
        dir,
        "org/repo",
        verdict(),
        1,
        line("^2.0.0"),
        NOW,
      ),
      "recorded",
    );
    const infos: Array<[string, Record<string, unknown> | undefined]> = [];
    const logger = {
      info: (m: string, f?: Record<string, unknown>) => infos.push([m, f]),
    } as unknown as Logger;
    assertEquals(
      await findOpenDependencyIncident(
        dir,
        "org/repo",
        line("^3.0.0"),
        NOW,
        logger,
      ),
      null,
    );
    assertEquals(infos.length, 1);
    assertStringIncludes(infos[0]![0], "evidence changed");
    assertEquals(infos[0]![1]?.dependency, "left-pad");
    assertEquals(infos[0]![1]?.version, "2.0.0");
    assertEquals(
      await recordDependencyIncident(
        dir,
        "org/repo",
        verdict(),
        2,
        line("^3.0.0"),
        NOW,
      ),
      "recorded",
    );
    assertEquals(
      (await findOpenDependencyIncident(dir, "org/repo", line("^3.0.0"), NOW))
        ?.firstPr,
      2,
    );
    assertEquals(
      (await findOpenDependencyIncident(dir, "org/repo", line("^2.0.0"), NOW))
        ?.firstPr,
      1,
    );
  });
});

Deno.test("a record written before fingerprints existed is ignored, so the failure is diagnosed afresh", async () => {
  await withDir(async (dir) => {
    await Deno.writeTextFile(
      `${dir}/dependency-incidents.json`,
      JSON.stringify([{
        repo: "org/repo",
        dependency: "left-pad",
        version: "2.0.0",
        eligibleAt: "2026-12-06T00:00:00Z",
        detail: FULL,
        firstPr: 3,
        recordedAt: "2026-12-03T00:00:00.000Z",
      }]),
    );
    const found = await findOpenDependencyIncident(
      dir,
      "org/repo",
      signal("left-pad", "1 day ago"),
      NOW,
    );
    assertEquals(found, null);
    assertEquals(
      await recordDependencyIncident(
        dir,
        "org/repo",
        verdict(),
        4,
        signal("left-pad", "1 day ago"),
        NOW,
      ),
      "recorded",
    );
    const fresh = await findOpenDependencyIncident(
      dir,
      "org/repo",
      signal("left-pad", "1 day ago"),
      NOW,
    );
    assertEquals(fresh?.signalFingerprint?.length, 64);
  });
});

Deno.test("recordDependencyIncident refuses signal text without an age-failure line", async () => {
  await withDir(async (dir) => {
    assertEquals(
      await recordDependencyIncident(
        dir,
        "org/repo",
        verdict(),
        1,
        "left-pad could not be installed",
        NOW,
      ),
      "refused",
    );
    assertEquals(await dependencyAgeSignalFingerprint(""), null);
    let exists = true;
    try {
      await Deno.stat(`${dir}/dependency-incidents.json`);
    } catch {
      exists = false;
    }
    assertEquals(exists, false, "a refusal writes nothing");
  });
});
