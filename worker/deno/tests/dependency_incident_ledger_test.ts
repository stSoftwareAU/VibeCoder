/**
 * Tests for the dependency-age incident ledger (Issue #5751).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  baseDependencyChangeCheck,
  dependencyAgeSignalFingerprint,
  findOpenDependencyIncident,
  isDependencyResolutionPath,
  MAX_INCIDENT_HORIZON_MS,
  parseDependencyAgeEligibility,
  parseDependencyAgeVerdict,
  readBaseHeadSha,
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

Deno.test("a pnpm publication cutoff change reuses the existing incident", async () => {
  await withDir(async (dir) => {
    const line = (cutoff: string, version = "2.0.0") =>
      "ERR_PNPM_NO_MATURE_MATCHING_VERSION No matching version found for " +
      `left-pad@^2.0.0 published by Thu Dec 03 2026 ${cutoff} ` +
      "GMT+0000 (Coordinated Universal Time) while fetching it from " +
      `https://registry.npmjs.org/. Version ${version} satisfies the specs ` +
      "but was released at Thu Dec 03 2026 08:00:00 GMT+0000 (Coordinated Universal Time)";
    assertEquals(
      await recordDependencyIncident(
        dir,
        "org/repo",
        verdict(),
        1,
        line("00:00:01"),
        NOW,
      ),
      "recorded",
    );
    const later = line("07:45:09");
    const found = await findOpenDependencyIncident(dir, "org/repo", later, NOW);
    assertEquals(found?.firstPr, 1);
    assertEquals(
      await recordDependencyIncident(dir, "org/repo", verdict(), 2, later, NOW),
      "already-open",
    );
    const entries = JSON.parse(
      await Deno.readTextFile(`${dir}/dependency-incidents.json`),
    );
    assertEquals(entries.length, 1);
    assertEquals(
      await findOpenDependencyIncident(
        dir,
        "org/repo",
        line("07:45:09", "2.1.0"),
        NOW,
      ),
      null,
    );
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

// ---------------------------------------------------------------------------
// Material base-branch change (Issue #5751): the same resolver output on a
// base that has since changed a dependency input is rechecked.
// ---------------------------------------------------------------------------

const BASE_A = "a".repeat(40);
const BASE_B = "b".repeat(40);

Deno.test("isDependencyResolutionPath tells dependency inputs from unrelated files", () => {
  for (
    const path of [
      "package.json",
      "web/pnpm-lock.yaml",
      "Cargo.lock",
      "crates/x/Cargo.toml",
      "deno.lock",
      "deno.json",
      "pnpm-workspace.yaml",
      ".npmrc",
      "renovate.json",
      ".cargo/config.toml",
      ".github/workflows/ci.yml",
      ".github/workflows/actions.lock",
      ".github/actions/setup/action.yml",
      ".github/actions/setup/install.sh",
      "custom/action.yaml",
      "web/.pnpmfile.cjs",
      "web/pnpmfile.cjs",
      ".yarnrc",
      "web/.yarnrc.yml",
      "web/.yarnrc.yaml",
      "worker/import_map.json",
      "worker/import-map.json",
      "web/patches/left-pad.patch",
      ".yarn/patches/left-pad.patch",
      "bump-deps.sh",
      "go.sum",
    ]
  ) {
    assertEquals(isDependencyResolutionPath(path), true, path);
  }
  for (
    const path of [
      "src/main.ts",
      "README.md",
      "docs/deno.md",
      "Cargo.rs",
      "docs/patches.md",
      "src/patches.ts",
    ]
  ) {
    assertEquals(isDependencyResolutionPath(path), false, path);
  }
});

Deno.test("a matched incident recorded on a base is rechecked only when the base changed a dependency input", async () => {
  await withDir(async (dir) => {
    assertEquals(
      await recordDependencyIncident(
        dir,
        "o/r",
        verdict(),
        1,
        signal(),
        NOW,
        undefined,
        BASE_A,
      ),
      "recorded",
    );
    const unchanged = baseDependencyChangeCheck(
      (args) =>
        Promise.resolve(
          args[1] === `repos/o/r/compare/${BASE_A}...main`
            ? "ahead\n1\nsrc/app.ts\n"
            : "diverged\n0\n",
        ),
      "o/r",
      "main",
    );
    assert(unchanged !== undefined);
    const found = await findOpenDependencyIncident(
      dir,
      "o/r",
      signal("left-pad", "2 days ago"),
      NOW,
      undefined,
      unchanged,
    );
    assertEquals(found?.baseSha, BASE_A);
    assertEquals(found?.firstPr, 1);

    const logs: string[] = [];
    const logger = {
      info: (m: string) => logs.push(m),
      warn: (m: string) => logs.push(m),
    } as unknown as Logger;
    assertEquals(
      await findOpenDependencyIncident(
        dir,
        "o/r",
        signal(),
        NOW,
        logger,
        () => Promise.resolve(true),
      ),
      null,
    );
    assertStringIncludes(logs.join("\n"), "base branch changed");

    // A comparison that fails is unknown state: fail open, recheck.
    assertEquals(
      await findOpenDependencyIncident(
        dir,
        "o/r",
        signal(),
        NOW,
        logger,
        () => Promise.reject(new Error("HTTP 502")),
      ),
      null,
    );
    assertStringIncludes(logs.join("\n"), "Could not compare");

    // Without a check (no base branch) the fingerprint match still holds.
    assertEquals(
      (await findOpenDependencyIncident(dir, "o/r", signal(), NOW))?.firstPr,
      1,
    );
  });
});

Deno.test("a record without a base commit cannot suppress a base recheck", async () => {
  await withDir(async (dir) => {
    await recordDependencyIncident(dir, "o/r", verdict(), 1, signal(), NOW);
    const found = await findOpenDependencyIncident(
      dir,
      "o/r",
      signal(),
      NOW,
      undefined,
      () => Promise.resolve(true),
    );
    assertEquals(found, null);
  });
});

Deno.test("re-proving the same failure on a new base moves the incident to that base", async () => {
  await withDir(async (dir) => {
    await recordDependencyIncident(
      dir,
      "o/r",
      verdict(),
      1,
      signal(),
      NOW,
      undefined,
      BASE_A,
    );
    assertEquals(
      await recordDependencyIncident(
        dir,
        "o/r",
        verdict("left-pad", "2026-12-07T00:00:00Z"),
        2,
        signal(),
        NOW,
        undefined,
        BASE_B,
      ),
      "rebased",
    );
    assertEquals(
      await recordDependencyIncident(
        dir,
        "o/r",
        verdict("left-pad", "2026-12-07T00:00:00Z"),
        3,
        signal(),
        NOW,
        undefined,
        BASE_B,
      ),
      "already-open",
    );
    const stored = JSON.parse(
      await Deno.readTextFile(`${dir}/dependency-incidents.json`),
    );
    assertEquals(stored.length, 1);
    assertEquals(stored[0].baseSha, BASE_B);
    assertEquals(stored[0].eligibleAt, "2026-12-07T00:00:00Z");
    assertEquals(stored[0].firstPr, 1);
    const compare = baseDependencyChangeCheck(
      (args) =>
        Promise.resolve(
          args[1] === `repos/o/r/compare/${BASE_B}...main`
            ? "identical\n0\n"
            : "ahead\n1\npnpm-lock.yaml\n",
        ),
      "o/r",
      "main",
    );
    assert(compare !== undefined);
    const found = await findOpenDependencyIncident(
      dir,
      "o/r",
      signal(),
      NOW,
      undefined,
      compare,
    );
    assertEquals(found?.baseSha, BASE_B);
    assertEquals(found?.eligibleAt, "2026-12-07T00:00:00Z");
    assertEquals(found?.firstPr, 1);
  });
});

Deno.test("identical age failures on different base branches keep independent incidents", async () => {
  await withDir(async (dir) => {
    const compare = () => Promise.resolve(false);
    const find = (baseRef: string) =>
      findOpenDependencyIncident(
        dir,
        "o/r",
        signal(),
        NOW,
        undefined,
        compare,
        baseRef,
      );
    const record = (baseRef: string, pr: number) =>
      recordDependencyIncident(
        dir,
        "o/r",
        verdict(),
        pr,
        signal(),
        NOW,
        undefined,
        BASE_A,
        baseRef,
      );
    assertEquals(await record("main", 1), "recorded");
    assertEquals(await find("release/1.x"), null);
    assertEquals(await record("release/1.x", 2), "recorded");
    assertEquals((await find("main"))?.firstPr, 1);
    assertEquals((await find("release/1.x"))?.firstPr, 2);
    assertEquals(await record("main", 3), "already-open");
    assertEquals(await find("release/2.x"), null);
  });
});

function fakeGh(answer: string | Error) {
  return () =>
    answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
}

Deno.test("baseDependencyChangeCheck reads the compare API and fails open", async () => {
  const check = async (answer: string | Error) => {
    const fn = baseDependencyChangeCheck(fakeGh(answer), "o/r", "main");
    assert(fn !== undefined);
    return await fn(BASE_A);
  };
  assertEquals(await check("identical\n0\n"), false);
  assertEquals(await check("ahead\n2\nsrc/a.ts\nREADME.md\n"), false);
  assertEquals(await check("ahead\n2\nsrc/a.ts\nweb/pnpm-lock.yaml\n"), true);
  // GitHub reports the old path separately for a rename.
  assertEquals(
    await check("ahead\n1\narchive/old-lock.txt\nweb/pnpm-lock.yaml\n"),
    true,
  );
  assertEquals(await check("ahead\n1\nsrc/new.ts\nsrc/old.ts\n"), false);
  assertEquals(await check("ahead\n2\nsrc/a.ts\n"), true);
  assertEquals(await check("ahead\n0\n"), true);
  assertEquals(await check("diverged\n1\nsrc/a.ts\n"), true);
  assertEquals(await check("behind\n0\n"), true);
  assertEquals(await check("ahead\n300\nsrc/a.ts\n"), true);
  assertEquals(await check(""), true);
  let rejected = false;
  try {
    await check(new Error("HTTP 404"));
  } catch {
    rejected = true;
  }
  assertEquals(rejected, true);

  const fn = baseDependencyChangeCheck(
    (args) =>
      Promise.resolve(
        args[1] === `repos/o/r/compare/${BASE_A}...release/1.x`
          ? "identical\n0"
          : "diverged\n0",
      ),
    "o/r",
    "release/1.x",
  );
  assert(fn !== undefined);
  assertEquals(await fn(BASE_A), false);

  // A record proven against another base branch cannot qualify this base.
  const onMain = baseDependencyChangeCheck(
    fakeGh("diverged\n1\npnpm-lock.yaml"),
    "o/r",
    "main",
  );
  assertEquals(await onMain?.(BASE_A, "release/1.x"), true);
  assertEquals(await onMain?.(BASE_A, "main"), true);

  for (const ref of [undefined, "", "-x", "a..b", "main branch"]) {
    assertEquals(baseDependencyChangeCheck(fakeGh(""), "o/r", ref), undefined);
  }
  const bad = baseDependencyChangeCheck(fakeGh(""), "o/r", "main");
  let refused = false;
  try {
    await bad?.("not-a-sha");
  } catch {
    refused = true;
  }
  assertEquals(refused, true);
});

Deno.test("readBaseHeadSha accepts only a commit SHA", async () => {
  assertEquals(
    await readBaseHeadSha(fakeGh(`${BASE_A}\n`), "o/r", "main"),
    BASE_A,
  );
  assertEquals(await readBaseHeadSha(fakeGh("oops"), "o/r", "main"), undefined);
  assertEquals(
    await readBaseHeadSha(fakeGh(new Error("HTTP 500")), "o/r", "main"),
    undefined,
  );
  assertEquals(
    await readBaseHeadSha(fakeGh(BASE_A), "o/r", undefined),
    undefined,
  );
  assertEquals(await readBaseHeadSha(fakeGh(BASE_A), "o/r", "-x"), undefined);
});

Deno.test("base dependency comparison invalidates incidents after resolver hook changes", async () => {
  for (
    const path of [
      "web/.pnpmfile.cjs",
      "web/patches/left-pad.patch",
      ".github/actions/setup/install.sh",
      "worker/import_map.json",
      "bump-deps.sh",
    ]
  ) {
    const changed = baseDependencyChangeCheck(
      () => Promise.resolve(`ahead\n1\n${path}\n`),
      "o/r",
      "main",
    );
    assert(changed !== undefined);
    assertEquals(await changed(BASE_A, "main"), true, path);
  }
});
