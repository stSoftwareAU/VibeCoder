/**
 * Tests for advisory_qualify.ts — the read-only PR advisory gate (Issue #5717).
 * A fake OSV answers by request and files are served from an in-memory map;
 * nothing touches the network.
 */
import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { parseArgs } from "../mod.ts";
import { fetchCrateVersions } from "../lib/osv_advisory_scan.ts";
import { advisoryQualifyCommand } from "../commands/advisory_qualify.ts";
import type { WorkerConfig } from "../types.ts";
import type { CrateIndexEntry } from "../lib/crates_sparse_index.ts";
import {
  type AdvisoryQualifyDeps,
  minimumAgeResolverFromConfig,
  runAdvisoryQualify,
  scanLockText,
} from "../lib/advisory_qualify.ts";

const NOW = new Date("2026-12-03T00:00:00.000Z");
const GHSA = "GHSA-7p2c-4hm3-jw9x";
const CONFIG = JSON.stringify({ minimumDependencyAge: "P1D" });

const lock = (npm: string[], jsr: string[] = []): string =>
  JSON.stringify({
    version: "5",
    npm: Object.fromEntries(npm.map((k) => [k, {}])),
    jsr: Object.fromEntries(jsr.map((k) => [k, {}])),
  });

const UNFIXABLE_VULN = {
  id: GHSA,
  aliases: [],
  database_specific: { severity: "HIGH" },
  affected: [{
    package: { ecosystem: "npm", name: "lodash" },
    ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }],
  }],
};

const FIXABLE_VULN = {
  ...UNFIXABLE_VULN,
  affected: [{
    package: { ecosystem: "npm", name: "lodash" },
    ranges: [{
      type: "SEMVER",
      events: [{ introduced: "0" }, { fixed: "4.17.21" }],
    }],
  }],
};

function fakeOsv(
  hits: Record<string, string[]>,
  status = 200,
  vuln: unknown = UNFIXABLE_VULN,
): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (status !== 200) {
      return Promise.resolve(new Response("down", { status }));
    }
    if (url.endsWith("/querybatch")) {
      const body = JSON.parse(String(init?.body)) as {
        queries: { package: { name: string }; version: string }[];
      };
      return Promise.resolve(Response.json({
        results: body.queries.map((q) => {
          const ids = hits[`${q.package.name}@${q.version}`];
          return ids ? { vulns: ids.map((id) => ({ id })) } : {};
        }),
      }));
    }
    if (url.endsWith(`/vulns/${GHSA}`) || url.includes("/vulns/GHSA-9c3f")) {
      return Promise.resolve(Response.json(vuln));
    }
    return Promise.reject(new Error(`unexpected URL ${url}`));
  }) as typeof fetch;
}

/** The Cargo.lock checksum every crate block in this file carries. */
const CRATE_CHECKSUM =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
/** A crates.io index answering the named crates; any other name rejects, naming it. */
const indexOf =
  (crates: Record<string, Record<string, CrateIndexEntry>>) =>
  (name: string): Promise<Record<string, CrateIndexEntry>> =>
    Object.hasOwn(crates, name)
      ? Promise.resolve(crates[name]!)
      : Promise.reject(new Error(`no fake crates.io index for ${name}`));
const SMALLVEC_INDEX: Record<string, CrateIndexEntry> = {
  "1.6.0": { checksum: CRATE_CHECKSUM, yanked: false },
};
const DEFAULT_CRATE_INDEX = indexOf({ smallvec: SMALLVEC_INDEX });

function makeDeps(
  files: Record<string, string>,
  osvFetch: typeof fetch,
  appended: Record<string, string> = {},
  times?: Record<string, string>,
  crateIndex: AdvisoryQualifyDeps["fetchCrateIndex"] = DEFAULT_CRATE_INDEX,
): AdvisoryQualifyDeps {
  return {
    readTextFile: (path) =>
      path in files
        ? Promise.resolve(files[path]!)
        : Promise.reject(new Error(`ENOENT: no such file ${path}`)),
    appendTextFile: (path, text) => {
      appended[path] = (appended[path] ?? "") + text;
      return Promise.resolve();
    },
    osv: {
      fetch: osvFetch,
      fetchTimeData: () =>
        times
          ? Promise.resolve(times)
          : Promise.reject(new Error("registry down")),
      fetchCrateVersions: () => Promise.reject(new Error("crates.io down")),
      now: NOW,
    },
    fetchCrateIndex: crateIndex,
  };
}

const OPTIONS = {
  baseLock: "base/deno.lock",
  candidateLock: "cand/deno.lock",
  config: "deno.json",
  inventory: "worker/deno/deno.lock",
};
const HITS = { "lodash@4.17.20": [GHSA] };

Deno.test("unchanged unfixable exposure passes and is reported as a tracked risk", async () => {
  const files = {
    "base/deno.lock": lock(["lodash@4.17.20"]),
    "cand/deno.lock": lock(["lodash@4.17.20"]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv(HITS)));
  assertEquals(r.success, true);
  assertEquals(
    r.message,
    [
      "advisory-qualify verdict: pass",
      `tracked risk (passes, not a clean scan): npm:lodash ${GHSA} 4.17.20 — no suitable fix: no-patch, candidate none published n/a, eligible n/a`,
    ].join("\n"),
  );
});

Deno.test("unchanged exposure with a suitable fix passes as a not-yet-due tracked risk", async () => {
  const files = {
    "base/deno.lock": lock(["lodash@4.17.20"]),
    "cand/deno.lock": lock(["lodash@4.17.20"]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(
    OPTIONS,
    makeDeps(
      files,
      fakeOsv(HITS, 200, FIXABLE_VULN),
      {},
      { "4.17.21": "2026-11-01T00:00:00.000Z" },
    ),
  );
  assertEquals(r.success, true);
  assertEquals(
    r.message,
    [
      "advisory-qualify verdict: pass",
      `tracked risk (passes, not a clean scan): npm:lodash ${GHSA} 4.17.20 — suitable fix 4.17.21 available, not yet due — no remediation deadline is defined by policy; the tracking issue is promoted to actionable`,
    ].join("\n"),
  );
});

Deno.test("a too-young advisory fix is suitable with or without an exclude in the base deno.json", async () => {
  const files = (config: string) => ({
    "base/deno.lock": lock(["lodash@4.17.20"]),
    "cand/deno.lock": lock(["lodash@4.17.20"]),
    "deno.json": config,
  });
  const times = { "4.17.21": "2026-12-02T12:00:00.000Z" };
  const run = (config: string) =>
    runAdvisoryQualify(
      OPTIONS,
      makeDeps(files(config), fakeOsv(HITS, 200, FIXABLE_VULN), {}, times),
    );
  // The quarantine guards routine bumps, not a CVE fix, so the fix the
  // advisory names is actionable at once and no manual override is needed.
  const youngMessage = [
    "advisory-qualify verdict: pass",
    `tracked risk (passes, not a clean scan): npm:lodash ${GHSA} 4.17.20 — suitable fix 4.17.21 available, not yet due — no remediation deadline is defined by policy; the tracking issue is promoted to actionable`,
  ].join("\n");
  const without = await run(JSON.stringify({ minimumDependencyAge: "P1D" }));
  assertEquals(without.success, true);
  assertEquals(without.message, youngMessage);
  const override = await run(JSON.stringify({
    minimumDependencyAge: { age: "P1D", exclude: ["npm:lodash"] },
  }));
  assertEquals(override.success, true);
  assertEquals(
    override.message,
    [
      "advisory-qualify verdict: pass",
      `tracked risk (passes, not a clean scan): npm:lodash ${GHSA} 4.17.20 — suitable fix 4.17.21 available, not yet due — no remediation deadline is defined by policy; the tracking issue is promoted to actionable`,
    ].join("\n"),
  );
  const otherPackage = await run(JSON.stringify({
    minimumDependencyAge: { age: "P1D", exclude: ["npm:other-pkg"] },
  }));
  assertEquals(otherPackage.success, true);
  assertEquals(otherPackage.message, youngMessage);
});

Deno.test("a registry outage fails the gate naming the cause", async () => {
  const files = {
    "base/deno.lock": lock(["lodash@4.17.20"]),
    "cand/deno.lock": lock(["lodash@4.17.20"]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(
    OPTIONS,
    makeDeps(files, fakeOsv(HITS, 200, FIXABLE_VULN)),
  );
  assertEquals(r.success, false);
  assertStringIncludes(
    r.message,
    "publication dates unavailable for lodash: registry down",
  );
});

Deno.test("a candidate that adds a vulnerable package fails naming it", async () => {
  const files = {
    "base/deno.lock": lock([]),
    "cand/deno.lock": lock(["lodash@4.17.20"]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv(HITS)));
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "verdict: fail");
  assertStringIncludes(r.message, "new or increased exposure for npm:lodash");
});

Deno.test("an unreadable base lock fails naming the read error", async () => {
  const files = { "cand/deno.lock": lock([]), "deno.json": CONFIG };
  const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv({})));
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "base advisory scan failed");
  assertStringIncludes(r.message, "ENOENT: no such file base/deno.lock");
});

Deno.test("a malformed candidate lock fails", async () => {
  const files = {
    "base/deno.lock": lock([]),
    "cand/deno.lock": "{not json",
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv({})));
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "candidate advisory scan failed");
  assertStringIncludes(r.message, "deno.lock is not valid JSON");
});

Deno.test("an OSV HTTP 503 fails the gate", async () => {
  const files = {
    "base/deno.lock": lock(["lodash@4.17.20"]),
    "cand/deno.lock": lock(["lodash@4.17.20"]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(
    OPTIONS,
    makeDeps(files, fakeOsv({}, 503)),
  );
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "HTTP 503");
});

Deno.test("a JSR-only lock passes and reports the uncovered count", async () => {
  const files = {
    "base/deno.lock": lock([], ["@std/path@1.0.0"]),
    "cand/deno.lock": lock([], ["@std/path@1.0.0", "@std/fs@1.0.0"]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv({})));
  assertEquals(r.success, true);
  assertStringIncludes(
    r.message,
    "2 packages are not covered by any advisory feed and were not scanned (JSR, or git and non-crates.io registry crates)",
  );
});

Deno.test("the report is appended to the summary file", async () => {
  const appended: Record<string, string> = {};
  const files = {
    "base/deno.lock": lock([]),
    "cand/deno.lock": lock([], ["@std/path@1.0.0"]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(
    { ...OPTIONS, summaryFile: "summary.md" },
    makeDeps(files, fakeOsv({}), appended),
  );
  assertEquals(r.success, true);
  const summary = appended["summary.md"] ?? "";
  assertStringIncludes(summary, "- advisory-qualify verdict: pass");
  assertStringIncludes(summary, "1 packages are not covered");
});

Deno.test("the summary file report has secrets redacted and the rest kept", async () => {
  const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
  const appended: Record<string, string> = {};
  const files = {
    "base/deno.lock": lock([]),
    "cand/deno.lock": lock([], ["@std/path@1.0.0"]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(
    {
      ...OPTIONS,
      inventory: `worker/${token}/deno.lock`,
      summaryFile: "summary.md",
    },
    makeDeps(files, fakeOsv({}), appended),
  );
  assertEquals(r.success, true);
  const summary = appended["summary.md"] ?? "";
  assertEquals(summary.includes(token), false);
  assertStringIncludes(summary, "***REDACTED***");
  assertStringIncludes(summary, "### Advisory qualification (worker/");
  assertStringIncludes(summary, "- advisory-qualify verdict: pass");
  assertStringIncludes(summary, "1 packages are not covered");
});

Deno.test("a missing required flag fails naming it", async () => {
  const r = await runAdvisoryQualify(
    { ...OPTIONS, candidateLock: undefined },
    makeDeps({}, fakeOsv({})),
  );
  assertEquals(r, {
    success: false,
    message: "advisory-qualify: --candidate-lock is required",
  });
});

Deno.test("a bad config fails closed", async () => {
  const files = {
    "base/deno.lock": lock([]),
    "cand/deno.lock": lock([]),
    "deno.json": JSON.stringify({ minimumDependencyAge: "P1Y" }),
  };
  const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv({})));
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "not a supported duration");
});

Deno.test("minimumAgeResolverFromConfig exclude globs match exactly, by prefix and across several wildcards", () => {
  const resolver = minimumAgeResolverFromConfig(JSON.stringify({
    minimumDependencyAge: {
      age: "P1D",
      exclude: ["npm:exact-pkg", "npm:@stsoftware/*", "npm:@a/*-core-*"],
    },
  }));
  assertEquals(resolver("exact-pkg"), 0);
  assertEquals(resolver("exact-pkg-2"), 24);
  assertEquals(resolver("@stsoftware/anything"), 0);
  assertEquals(resolver("@stsoftware"), 24);
  assertEquals(resolver("@a/x-core-y"), 0);
  assertEquals(resolver("@a/x-core"), 24);
  assertEquals(resolver("@a/core-"), 24);
  assertEquals(resolver("@b/x-core-y"), 24);
});

Deno.test("minimumAgeResolverFromConfig handles each form", () => {
  assertEquals(minimumAgeResolverFromConfig("{}")("lodash"), null);
  assertEquals(minimumAgeResolverFromConfig(CONFIG)("lodash"), 24);
  assertEquals(
    minimumAgeResolverFromConfig('{"minimumDependencyAge":1440}')("lodash"),
    24,
  );
  assertEquals(
    minimumAgeResolverFromConfig('{"minimumDependencyAge":"PT36H"}')("x"),
    36,
  );
  const withExclude = minimumAgeResolverFromConfig(JSON.stringify({
    minimumDependencyAge: { age: "P1D", exclude: ["npm:@stsoftware/*"] },
  }));
  assertEquals(withExclude("@stsoftware/core"), 0);
  assertEquals(withExclude("@other/core"), 24);
  assertEquals(withExclude("lodash"), 24);
  const err = assertThrows(() =>
    minimumAgeResolverFromConfig('{"minimumDependencyAge":"soon"}')
  );
  assert(err instanceof Error);
  assertStringIncludes(err.message, "not a supported duration");
  assertThrows(
    () =>
      minimumAgeResolverFromConfig(
        '{"minimumDependencyAge":{"age":"P1D","exclude":["bad"]}}',
      ),
    Error,
    "exclude",
  );
  assertThrows(
    () => minimumAgeResolverFromConfig("{oops"),
    Error,
    "not valid JSON",
  );
});

Deno.test("same versions with a new upstream dependency path fail qualification", async () => {
  const graph = (newPath: boolean, integrity = "a") =>
    JSON.stringify({
      version: "5",
      npm: {
        "lodash@4.17.20": { integrity },
        "first@1.0.0": { dependencies: ["lodash"] },
        "second@1.0.0": { dependencies: newPath ? ["lodash"] : [] },
        "root@1.0.0": { dependencies: ["first", "second"] },
      },
    });
  const base = graph(false);
  for (
    const [candidate, success] of [
      [base, true],
      [graph(true), false],
      [graph(false, "changed"), false],
    ] as const
  ) {
    const files = {
      "base/deno.lock": base,
      "cand/deno.lock": candidate,
      "deno.json": CONFIG,
    };
    const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv(HITS)));
    assertEquals(r.success, success);
    if (!success) {
      assertStringIncludes(
        r.message,
        "new or increased exposure for npm:lodash",
      );
      assertStringIncludes(
        r.message,
        "dependency paths/instances not on the base",
      );
    }
  }
});

Deno.test("a new peer context or direct workspace path increases exposure", async () => {
  const graph = (peer: string, direct: boolean) =>
    JSON.stringify({
      version: "5",
      npm: {
        [`lodash@4.17.20_${peer}@1.0.0`]: { integrity: "a" },
        "root@1.0.0": { dependencies: [`lodash@4.17.20_${peer}@1.0.0`] },
      },
      specifiers: {
        "npm:lodash@4.17.20": `4.17.20_${peer}@1.0.0`,
      },
      workspace: {
        dependencies: direct ? ["npm:lodash@4.17.20"] : [],
      },
    });
  for (const candidate of [graph("peerB", false), graph("peerA", true)]) {
    const files = {
      "base/deno.lock": graph("peerA", false),
      "cand/deno.lock": candidate,
      "deno.json": CONFIG,
    };
    const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv(HITS)));
    assertEquals(r.success, false);
    assertStringIncludes(r.message, "new or increased exposure for npm:lodash");
  }
});

const CRATE_GHSA = "GHSA-9c3f-xh7v-2m4q";
const crateVuln = {
  id: CRATE_GHSA,
  aliases: [],
  database_specific: { severity: "HIGH" },
  affected: [{
    package: { ecosystem: "crates.io", name: "smallvec" },
    ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }],
  }],
};
const CRATES_SOURCE = "registry+https://github.com/rust-lang/crates.io-index";
const crateBlock = (name: string, version: string, source = CRATES_SOURCE) =>
  `[[package]]
name = "${name}"
version = "${version}"
source = "${source}"
${source.startsWith("registry+") ? `checksum = "${CRATE_CHECKSUM}"\n` : ""}`;
const cargoLock = (crates: string[]): string =>
  `# This file is automatically @generated by Cargo.
# It is not intended for manual editing.
version = 4

[[package]]
name = "app"
version = "0.1.0"
dependencies = [
${crates.map((c) => ` "${/name = "([^"]+)"/.exec(c)![1]}",`).join("\n")}
]

${crates.join("\n")}`;
const SMALLVEC = crateBlock("smallvec", "1.6.0");
const CARGO_OPTIONS = {
  baseLock: "base/Cargo.lock",
  candidateLock: "cand/Cargo.lock",
  minimumAgeHours: "24",
  inventory: "service/Cargo.lock",
};
const CRATE_HITS = { "smallvec@1.6.0": [CRATE_GHSA] };
const cargoDeps = (files: Record<string, string>) =>
  makeDeps(files, fakeOsv(CRATE_HITS, 200, crateVuln));

Deno.test("an unchanged vulnerable crate with no suitable fix passes as a tracked risk naming crates.io:<crate>", async () => {
  const text = cargoLock([SMALLVEC]);
  const files = { "base/Cargo.lock": text, "cand/Cargo.lock": text };
  const r = await runAdvisoryQualify(CARGO_OPTIONS, cargoDeps(files));
  assertEquals(r.success, true);
  assertStringIncludes(r.message, "advisory-qualify verdict: pass");
  assertStringIncludes(
    r.message,
    `tracked risk (passes, not a clean scan): crates.io:smallvec ${CRATE_GHSA} 1.6.0 — no suitable fix: no-patch`,
  );
});

Deno.test("a candidate Cargo.lock that adds a vulnerable crate fails", async () => {
  const files = {
    "base/Cargo.lock": cargoLock([]),
    "cand/Cargo.lock": cargoLock([SMALLVEC]),
  };
  const deps = cargoDeps(files);
  deps.osv.fetchCrateVersions = () =>
    Promise.resolve({
      "1.6.0": { publishedAt: "2026-11-01T00:00:00Z", yanked: false },
    });
  const r = await runAdvisoryQualify(CARGO_OPTIONS, deps);
  assertEquals(r.success, false);
  assertEquals(r.retryPackages, [{ name: "smallvec", version: "1.6.0" }]);
  assertStringIncludes(
    r.message,
    "new or increased exposure for crates.io:smallvec",
  );
});

Deno.test("bumping only the workspace crate's own version keeps an unchanged vulnerable crate a tracked risk", async () => {
  const base = cargoLock([SMALLVEC]);
  const files = {
    "base/Cargo.lock": base,
    "cand/Cargo.lock": base.replace('version = "0.1.0"', 'version = "0.1.1"'),
  };
  assert(files["cand/Cargo.lock"] !== base);
  const r = await runAdvisoryQualify(CARGO_OPTIONS, cargoDeps(files));
  assertEquals(r.success, true, r.message);
  assertStringIncludes(r.message, "advisory-qualify verdict: pass");
  assertStringIncludes(
    r.message,
    `tracked risk (passes, not a clean scan): crates.io:smallvec ${CRATE_GHSA} 1.6.0`,
  );
});

Deno.test("a bump of a path crate that Cargo names with its version keeps unchanged exposure a tracked risk", async () => {
  // Cargo writes "name version" for a dependency whose name is ambiguous;
  // here a path crate "util" shares its name with a crates.io crate.
  const lockWith = (utilVersion: string) =>
    cargoLock([SMALLVEC]).replace(
      ' "smallvec",',
      ` "smallvec",\n "util ${utilVersion}",\n "util 2.0.0",`,
    ) + `
[[package]]
name = "util"
version = "${utilVersion}"
dependencies = [
 "smallvec",
]

${crateBlock("util", "2.0.0")}`;
  const files = {
    "base/Cargo.lock": lockWith("0.1.0"),
    "cand/Cargo.lock": lockWith("0.1.1"),
  };
  // The retained path-named crate util 2.0.0 is a crates.io package, so it too needs an index answer.
  const r = await runAdvisoryQualify(
    CARGO_OPTIONS,
    makeDeps(
      files,
      fakeOsv(CRATE_HITS, 200, crateVuln),
      {},
      undefined,
      indexOf({
        smallvec: SMALLVEC_INDEX,
        util: { "2.0.0": { checksum: CRATE_CHECKSUM, yanked: false } },
      }),
    ),
  );
  assertEquals(r.success, true, r.message);
  assertStringIncludes(
    r.message,
    `tracked risk (passes, not a clean scan): crates.io:smallvec ${CRATE_GHSA} 1.6.0`,
  );
});

Deno.test("a version bump plus a new workspace crate depending on a vulnerable crate still fails", async () => {
  const base = cargoLock([SMALLVEC]);
  const files = {
    "base/Cargo.lock": base,
    "cand/Cargo.lock": base.replace('version = "0.1.0"', 'version = "0.1.1"') +
      `
[[package]]
name = "tool"
version = "0.1.0"
dependencies = [
 "smallvec",
]
`,
  };
  const r = await runAdvisoryQualify(CARGO_OPTIONS, cargoDeps(files));
  assertEquals(r.success, false);
  assertStringIncludes(
    r.message,
    "new or increased exposure for crates.io:smallvec",
  );
});

Deno.test("a Cargo.lock without --minimum-age-hours fails naming the flag, and passes with it", async () => {
  const files = {
    "base/Cargo.lock": cargoLock([SMALLVEC]),
    "cand/Cargo.lock": cargoLock([SMALLVEC]),
  };
  const without = await runAdvisoryQualify(
    { ...CARGO_OPTIONS, minimumAgeHours: undefined },
    cargoDeps(files),
  );
  assertEquals(without.success, false);
  assertStringIncludes(without.message, "--minimum-age-hours");
  const withAge = await runAdvisoryQualify(CARGO_OPTIONS, cargoDeps(files));
  assertEquals(withAge.success, true);
});

Deno.test("a Cargo.lock with --config is refused", async () => {
  const files = {
    "base/Cargo.lock": cargoLock([]),
    "cand/Cargo.lock": cargoLock([]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(
    { ...CARGO_OPTIONS, config: "deno.json" },
    cargoDeps(files),
  );
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "--config is not allowed with Cargo.lock");
});

Deno.test("a deno.lock with --minimum-age-hours is refused", async () => {
  const files = {
    "base/deno.lock": lock([]),
    "cand/deno.lock": lock([]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(
    { ...OPTIONS, minimumAgeHours: "24" },
    makeDeps(files, fakeOsv({})),
  );
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "--minimum-age-hours is not allowed");
  assertStringIncludes(r.message, "deno.json");
});

Deno.test("mismatched lockfile basenames are refused", async () => {
  const files = {
    "base/deno.lock": lock([]),
    "cand/Cargo.lock": cargoLock([]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(
    { ...OPTIONS, candidateLock: "cand/Cargo.lock" },
    makeDeps(files, fakeOsv({})),
  );
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "same kind of lockfile");
});

Deno.test("an unsupported lockfile basename fails naming it", async () => {
  const r = await runAdvisoryQualify(
    {
      ...OPTIONS,
      baseLock: "a/package-lock.json",
      candidateLock: "b/package-lock.json",
    },
    makeDeps({ "deno.json": CONFIG }, fakeOsv({})),
  );
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "unsupported lockfile b/package-lock.json");
});

Deno.test("a git crate is counted in the not-covered line", async () => {
  const gitCrate = crateBlock(
    "internal-sdk",
    "0.3.0",
    "git+https://github.com/acme/internal-sdk?rev=abc123#abc123abc123abc123abc123abc123abc123abc1",
  );
  const files = {
    "base/Cargo.lock": cargoLock([]),
    "cand/Cargo.lock": cargoLock([gitCrate]),
  };
  const r = await runAdvisoryQualify(CARGO_OPTIONS, cargoDeps(files));
  assertEquals(r.success, true);
  assertStringIncludes(
    r.message,
    "1 packages are not covered by any advisory feed and were not scanned (JSR, or git and non-crates.io registry crates)",
  );
});

Deno.test("a deno.lock with neither --config nor an age is refused naming --config", async () => {
  const files = { "base/deno.lock": lock([]), "cand/deno.lock": lock([]) };
  const deps = makeDeps({ ...files, "deno.json": CONFIG }, fakeOsv({}));
  const r = await runAdvisoryQualify({ ...OPTIONS, config: undefined }, deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "--config is required for deno.lock");
  const withConfig = await runAdvisoryQualify(OPTIONS, deps);
  assertEquals(withConfig.success, true);
});

Deno.test("a Cargo.lock with a negative or non-numeric --minimum-age-hours is refused", async () => {
  const files = {
    "base/Cargo.lock": cargoLock([SMALLVEC]),
    "cand/Cargo.lock": cargoLock([SMALLVEC]),
  };
  for (const bad of ["-1", "abc"]) {
    const r = await runAdvisoryQualify(
      { ...CARGO_OPTIONS, minimumAgeHours: bad },
      cargoDeps(files),
    );
    assertEquals(r.success, false);
    assertStringIncludes(
      r.message,
      "--minimum-age-hours must be a non-negative number of hours",
    );
  }
  const zero = await runAdvisoryQualify(
    { ...CARGO_OPTIONS, minimumAgeHours: " 0 " },
    cargoDeps(files),
  );
  assertEquals(zero.success, true);
});

Deno.test("scanLockText fails closed on an unsupported lockfile basename", async () => {
  const { scan } = await scanLockText(
    "{}",
    "x/package-lock.json",
    "x/package-lock.json",
    () => null,
    makeDeps({}, fakeOsv({})).osv,
  );
  assertEquals(scan.kind, "failed");
  assertStringIncludes(
    (scan as { reason: string }).reason,
    "unsupported lockfile x/package-lock.json",
  );
});

Deno.test("through parseArgs, the command scans a Cargo.lock for --minimum-age-hours 24 and 0 and refuses -1", async () => {
  // A lock with only the path crate has no crates.io package, so the scan
  // makes no request and the verdict proves the flag reached the scan.
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/b`);
    await Deno.mkdir(`${dir}/c`);
    await Deno.writeTextFile(`${dir}/b/Cargo.lock`, cargoLock([]));
    await Deno.writeTextFile(`${dir}/c/Cargo.lock`, cargoLock([]));
    const run = (hours: string[]) => {
      const { args } = parseArgs([
        "advisory-qualify",
        "--base-lock",
        `${dir}/b/Cargo.lock`,
        "--candidate-lock",
        `${dir}/c/Cargo.lock`,
        "--minimum-age-hours",
        ...hours,
        "--inventory",
        "Cargo.lock",
      ]);
      return advisoryQualifyCommand.execute(args, {} as WorkerConfig);
    };
    for (const hours of ["24", "0"]) {
      const r = await run([hours]);
      assertEquals(r.success, true, r.message);
      assertStringIncludes(r.message, "advisory-qualify verdict: pass");
    }
    for (const bad of [["-1"], []]) {
      // [] leaves the flag with no value, which parseArgs delivers as true.
      const r = await run(bad);
      assertEquals(r.success, false);
      assertStringIncludes(
        r.message,
        "--minimum-age-hours must be a non-negative number of hours",
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Cargo qualification offers a published fix inside the configured minimum age as a security fix", async () => {
  const text = cargoLock([SMALLVEC]);
  const files = { "base/Cargo.lock": text, "cand/Cargo.lock": text };
  const fixed = {
    ...crateVuln,
    affected: [{
      package: { ecosystem: "crates.io", name: "smallvec" },
      ranges: [{
        type: "SEMVER",
        events: [{ introduced: "0" }, { fixed: "1.6.1" }],
      }],
    }],
  };
  const deps = makeDeps(files, fakeOsv(CRATE_HITS, 200, fixed));
  deps.osv.fetchCrateVersions = () =>
    Promise.resolve({
      "1.6.1": { publishedAt: "2026-12-02T12:00:00.000Z", yanked: false },
    });
  const young = await runAdvisoryQualify(CARGO_OPTIONS, deps);
  assertEquals(young.success, true);
  assertStringIncludes(young.message, "suitable fix 1.6.1 available");
  const eligible = await runAdvisoryQualify(
    { ...CARGO_OPTIONS, minimumAgeHours: "0" },
    deps,
  );
  assertEquals(eligible.success, true);
  assertStringIncludes(eligible.message, "suitable fix 1.6.1 available");
});

Deno.test("a supported candidate lock with an unsupported base basename is refused", async () => {
  const r = await runAdvisoryQualify(
    { ...CARGO_OPTIONS, baseLock: "base/package-lock.json" },
    cargoDeps({ "cand/Cargo.lock": cargoLock([]) }),
  );
  assertEquals(r.success, false);
  assertStringIncludes(
    r.message,
    "unsupported lockfile base/package-lock.json",
  );
});

// Introduced-package registry check (Issue #5717).
const registryDeps = (
  files: Record<string, string>,
  crates: Record<string, { publishedAt: string; yanked: boolean }> | Error,
  times: Record<string, string> = {},
) => {
  const deps = makeDeps(files, fakeOsv({}), {}, times);
  deps.osv.fetchCrateVersions = () =>
    crates instanceof Error ? Promise.reject(crates) : Promise.resolve(crates);
  return deps;
};
const hoursAgo = (h: number): string =>
  new Date(NOW.getTime() - h * 3_600_000).toISOString();
const NEW_CRATE = crateBlock("newcrate", "1.0.0");
const newCrateFiles = () => ({
  "base/Cargo.lock": cargoLock([]),
  "cand/Cargo.lock": cargoLock([NEW_CRATE]),
});

Deno.test("an unchanged lockfile makes no introduced-package registry lookups", async () => {
  const text = cargoLock([SMALLVEC]);
  const deps = registryDeps(
    { "base/Cargo.lock": text, "cand/Cargo.lock": text },
    new Error("must not be called"),
  );
  deps.osv.fetch = fakeOsv({});
  const r = await runAdvisoryQualify(CARGO_OPTIONS, deps);
  assertEquals(r.success, true, r.message);
  assertEquals(r.message, "advisory-qualify verdict: pass");
});

Deno.test("a newly introduced crate published 1h ago fails; 48h ago passes", async () => {
  const young = registryDeps(newCrateFiles(), {
    "1.0.0": { publishedAt: hoursAgo(1), yanked: false },
  });
  const r = await runAdvisoryQualify(CARGO_OPTIONS, young);
  assertEquals(r.success, false);
  assertEquals(
    r.message,
    [
      "advisory-qualify verdict: fail",
      `failure: newly introduced crates.io:newcrate@1.0.0 is younger than the 24h minimum dependency age: published ${
        hoursAgo(1)
      }, eligible ${hoursAgo(-23)}`,
    ].join("\n"),
  );
  const old = registryDeps(newCrateFiles(), {
    "1.0.0": { publishedAt: hoursAgo(48), yanked: false },
  });
  const ok = await runAdvisoryQualify(CARGO_OPTIONS, old);
  assertEquals(ok.success, true, ok.message);
  assertEquals(ok.message, "advisory-qualify verdict: pass");
});

Deno.test("a crate published exactly the minimum age ago passes", async () => {
  const deps = registryDeps(newCrateFiles(), {
    "1.0.0": { publishedAt: hoursAgo(24), yanked: false },
  });
  const r = await runAdvisoryQualify(CARGO_OPTIONS, deps);
  assertEquals(r.success, true, r.message);
});

Deno.test("a newly introduced yanked crate fails; the same unyanked passes", async () => {
  const yanked = registryDeps(newCrateFiles(), {
    "1.0.0": { publishedAt: hoursAgo(500), yanked: true },
  });
  const r = await runAdvisoryQualify(CARGO_OPTIONS, yanked);
  assertEquals(r.success, false);
  assertEquals(
    r.message,
    [
      "advisory-qualify verdict: fail",
      "failure: crates.io:newcrate@1.0.0 is yanked on crates.io",
    ].join("\n"),
  );
  const fine = registryDeps(newCrateFiles(), {
    "1.0.0": { publishedAt: hoursAgo(500), yanked: false },
  });
  assertEquals(
    (await runAdvisoryQualify(CARGO_OPTIONS, fine)).success,
    true,
  );
});

Deno.test("a crates.io lookup failure fails closed with the cause", async () => {
  const deps = registryDeps(newCrateFiles(), new Error("crates.io 503"));
  const r = await runAdvisoryQualify(CARGO_OPTIONS, deps);
  assertEquals(r.success, false);
  assertStringIncludes(
    r.message,
    "failure: registry lookup failed for crates.io:newcrate@1.0.0: crates.io 503",
  );
});

Deno.test("a registry lookup failure withholds the retry set even when an advisory hit is retryable", async () => {
  // smallvec alone would be retryable (see the vulnerable-crate test above);
  // the failed lookup for newcrate must still suppress retryPackages.
  const deps = makeDeps(
    {
      "base/Cargo.lock": cargoLock([]),
      "cand/Cargo.lock": cargoLock([SMALLVEC, NEW_CRATE]),
    },
    fakeOsv(CRATE_HITS, 200, crateVuln),
  );
  deps.osv.fetchCrateVersions = (name: string) =>
    name === "newcrate"
      ? Promise.reject(new Error("crates.io 503"))
      : Promise.resolve({
        "1.6.0": { publishedAt: "2026-11-01T00:00:00Z", yanked: false },
      });
  const r = await runAdvisoryQualify(CARGO_OPTIONS, deps);
  assertEquals(r.success, false);
  assertEquals(r.retryPackages, undefined);
  assertStringIncludes(
    r.message,
    "failure: registry lookup failed for crates.io:newcrate@1.0.0: crates.io 503",
  );
});

Deno.test("a version absent from the registry data fails closed", async () => {
  const deps = registryDeps(newCrateFiles(), {
    "9.9.9": { publishedAt: hoursAgo(500), yanked: false },
  });
  const r = await runAdvisoryQualify(CARGO_OPTIONS, deps);
  assertEquals(r.success, false);
  assertStringIncludes(
    r.message,
    "failure: registry has no record of crates.io:newcrate@1.0.0",
  );
});

Deno.test("deno.lock: a young introduced npm package fails; an excluded one passes with no lookup", async () => {
  const files = {
    "base/deno.lock": lock([]),
    "cand/deno.lock": lock(["fresh@1.0.0"]),
    "deno.json": CONFIG,
  };
  const young = registryDeps(files, new Error("unused"), {
    "1.0.0": hoursAgo(2),
  });
  const r = await runAdvisoryQualify(OPTIONS, young);
  assertEquals(r.success, false);
  assertEquals(
    r.message,
    [
      "advisory-qualify verdict: fail",
      `failure: newly introduced npm:fresh@1.0.0 is younger than the 24h minimum dependency age: published ${
        hoursAgo(2)
      }, eligible ${hoursAgo(-22)}`,
    ].join("\n"),
  );
  const excluded = registryDeps(
    {
      ...files,
      "deno.json": JSON.stringify({
        minimumDependencyAge: { age: "P1D", exclude: ["npm:fresh"] },
      }),
    },
    new Error("unused"),
  );
  const ok = await runAdvisoryQualify(OPTIONS, excluded);
  assertEquals(ok.success, true, ok.message);
});

Deno.test("a version bump of an existing package is checked as introduced", async () => {
  const files = {
    "base/deno.lock": lock(["fresh@1.0.0"]),
    "cand/deno.lock": lock(["fresh@1.0.1"]),
    "deno.json": CONFIG,
  };
  const deps = registryDeps(files, new Error("unused"), {
    "1.0.0": hoursAgo(500),
    "1.0.1": hoursAgo(1),
  });
  const r = await runAdvisoryQualify(OPTIONS, deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "failure: newly introduced npm:fresh@1.0.1");
});

/** The `app` crate's manifest stating `requirement` on smallvec. */
const appManifest = (requirement: string) =>
  `[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nsmallvec = ${requirement}\n`;

/** Deps for a Cargo.lock run with the given crates.io index and version listing. */
const retentionDeps = (
  files: Record<string, string>,
  index: AdvisoryQualifyDeps["fetchCrateIndex"],
  versions: Record<string, { publishedAt: string; yanked: boolean }>,
): AdvisoryQualifyDeps => {
  const deps = makeDeps(files, fakeOsv({}), {}, undefined, index);
  return {
    ...deps,
    osv: { ...deps.osv, fetchCrateVersions: () => Promise.resolve(versions) },
    fetchCrateIndex: async (name) => ({
      ...Object.fromEntries(
        Object.entries(versions).map(([version, info]) => [
          version,
          {
            checksum: CRATE_CHECKSUM,
            yanked: info.yanked,
            dependencies: [],
            features: {},
          },
        ]),
      ),
      ...await index(name),
    }),
  };
};
const YANKED_SMALLVEC = indexOf({
  smallvec: { "1.6.0": { checksum: CRATE_CHECKSUM, yanked: true } },
});
/** 48 hours before NOW. */
const OLD = "2026-12-01T00:00:00.000Z";

Deno.test("a yanked crate retained unchanged with no newer version passes as a tracked registry finding", async () => {
  const text = cargoLock([SMALLVEC]);
  const files = { "base/Cargo.lock": text, "cand/Cargo.lock": text };
  const r = await runAdvisoryQualify(
    CARGO_OPTIONS,
    retentionDeps(files, YANKED_SMALLVEC, {
      "1.6.0": { publishedAt: OLD, yanked: true },
    }),
  );
  assertEquals(r.success, true, r.message);
  assertEquals(
    r.message,
    [
      "advisory-qualify verdict: pass",
      "tracked registry finding (passes, not a clean scan): crates.io:smallvec@1.6.0 is yanked on crates.io and retained unchanged from the base with a verified checksum and unchanged exposure — no eligible replacement: no-patch, candidate none published n/a, eligible n/a, recheck 2026-12-10T00:00:00.000Z",
    ].join("\n"),
  );
});

Deno.test("a yanked crate with an eligible replacement published before the minimum age fails naming it", async () => {
  const text = cargoLock([SMALLVEC]);
  const files = {
    "base/Cargo.lock": text,
    "cand/Cargo.lock": text,
    "cand/Cargo.toml": appManifest('"1"'),
  };
  const r = await runAdvisoryQualify(
    { ...CARGO_OPTIONS, manifests: "cand/Cargo.toml" },
    retentionDeps(files, YANKED_SMALLVEC, {
      "1.6.0": { publishedAt: OLD, yanked: true },
      "1.6.1": { publishedAt: OLD, yanked: false },
    }),
  );
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "advisory-qualify verdict: fail");
  assertStringIncludes(
    r.message,
    "failure: retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.6.1 published 2026-12-01T00:00:00.000Z: update to it",
  );
});

Deno.test("a crates.io index lookup that fails fails the gate closed, naming the cause", async () => {
  const text = cargoLock([SMALLVEC]);
  const files = { "base/Cargo.lock": text, "cand/Cargo.lock": text };
  const r = await runAdvisoryQualify(
    CARGO_OPTIONS,
    retentionDeps(
      files,
      () => Promise.reject(new Error("crates.io index unreachable")),
      {},
    ),
  );
  assertEquals(r.success, false);
  assertStringIncludes(
    r.message,
    "failure: crates.io index lookup failed for crates.io:smallvec@1.6.0: crates.io index unreachable",
  );
});

Deno.test("a retained yanked crate whose checksum differs from the index fails as possible compromise", async () => {
  const text = cargoLock([SMALLVEC]);
  const files = { "base/Cargo.lock": text, "cand/Cargo.lock": text };
  const index = indexOf({
    smallvec: { "1.6.0": { checksum: "f".repeat(64), yanked: true } },
  });
  const r = await runAdvisoryQualify(
    CARGO_OPTIONS,
    retentionDeps(files, index, {}),
  );
  assertEquals(r.success, false);
  assertStringIncludes(
    r.message,
    "failure: retained yanked crates.io:smallvec@1.6.0 checksum does not match the crates.io index: possible compromise, escalate",
  );
});

const ONE_HOUR_AGO = "2026-12-02T23:00:00.000Z";
const TWENTY_FIVE_HOURS_AGO = "2026-12-01T23:00:00.000Z";
const YANKED_PASS_HEADER = "advisory-qualify verdict: pass";

Deno.test("a yanked crate retained at different Cargo.lock checksums on the base and the candidate fails identity", async () => {
  const OTHER_CKSUM = "f".repeat(64);
  const files = {
    "base/Cargo.lock": cargoLock([SMALLVEC]),
    "cand/Cargo.lock": cargoLock([
      SMALLVEC.replace(CRATE_CHECKSUM, OTHER_CKSUM),
    ]),
  };
  const index = indexOf({
    smallvec: { "1.6.0": { checksum: OTHER_CKSUM, yanked: true } },
  });
  const r = await runAdvisoryQualify(
    CARGO_OPTIONS,
    retentionDeps(files, index, {
      "1.6.0": { publishedAt: OLD, yanked: true },
    }),
  );
  assertEquals(r, {
    success: false,
    message: [
      "advisory-qualify verdict: fail",
      "failure: retained yanked crates.io:smallvec@1.6.0 has a different checksum on the base and the candidate",
    ].join("\n"),
  });
});

Deno.test("a yanked crate's replacement is judged by the configured minimum age: too young is tracked, old enough fails", async () => {
  const text = cargoLock([SMALLVEC]);
  const files = {
    "base/Cargo.lock": text,
    "cand/Cargo.lock": text,
    "cand/Cargo.toml": appManifest('"1"'),
  };
  const listing = (publishedAt: string) => ({
    "1.6.0": { publishedAt: OLD, yanked: true },
    "1.6.1": { publishedAt, yanked: false },
  });
  const young = await runAdvisoryQualify(
    { ...CARGO_OPTIONS, minimumAgeHours: "24", manifests: "cand/Cargo.toml" },
    retentionDeps(files, YANKED_SMALLVEC, listing(ONE_HOUR_AGO)),
  );
  assertEquals(young, {
    success: true,
    message: [
      YANKED_PASS_HEADER,
      "tracked registry finding (passes, not a clean scan): crates.io:smallvec@1.6.0 is yanked on crates.io and retained unchanged from the base with a verified checksum and unchanged exposure — no eligible replacement: too-young, candidate 1.6.1 published 2026-12-02T23:00:00.000Z, eligible 2026-12-03T23:00:00.000Z, recheck 2026-12-03T23:00:00.000Z",
    ].join("\n"),
  });
  // 25 hours old clears a 24-hour minimum, so it fails naming 1.6.1; the same
  // replacement is still too young under 48 hours, so it is tracked instead.
  const eligible = await runAdvisoryQualify(
    { ...CARGO_OPTIONS, minimumAgeHours: "24", manifests: "cand/Cargo.toml" },
    retentionDeps(files, YANKED_SMALLVEC, listing(TWENTY_FIVE_HOURS_AGO)),
  );
  assertEquals(eligible, {
    success: false,
    message: [
      "advisory-qualify verdict: fail",
      "failure: retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.6.1 published 2026-12-01T23:00:00.000Z: update to it",
    ].join("\n"),
  });
  const longer = await runAdvisoryQualify(
    { ...CARGO_OPTIONS, minimumAgeHours: "48", manifests: "cand/Cargo.toml" },
    retentionDeps(files, YANKED_SMALLVEC, listing(TWENTY_FIVE_HOURS_AGO)),
  );
  assertEquals(longer, {
    success: true,
    message: [
      YANKED_PASS_HEADER,
      "tracked registry finding (passes, not a clean scan): crates.io:smallvec@1.6.0 is yanked on crates.io and retained unchanged from the base with a verified checksum and unchanged exposure — no eligible replacement: too-young, candidate 1.6.1 published 2026-12-01T23:00:00.000Z, eligible 2026-12-03T23:00:00.000Z, recheck 2026-12-03T23:00:00.000Z",
    ].join("\n"),
  });
});

Deno.test("a candidate that adds a new dependency path to a retained yanked crate fails as new exposure", async () => {
  const base = cargoLock([SMALLVEC]);
  const files = {
    "base/Cargo.lock": base,
    "cand/Cargo.lock": base +
      `
[[package]]
name = "tool"
version = "0.1.0"
dependencies = [
 "smallvec",
]
`,
  };
  const r = await runAdvisoryQualify(
    CARGO_OPTIONS,
    retentionDeps(files, YANKED_SMALLVEC, {
      "1.6.0": { publishedAt: OLD, yanked: true },
    }),
  );
  assertEquals(r.success, false);
  assertStringIncludes(
    r.message,
    "failure: retained yanked crates.io:smallvec@1.6.0 has new or increased exposure in the candidate",
  );
});

Deno.test("a deno.lock run never consults the crates.io index", async () => {
  const files = {
    "base/deno.lock": lock(["lodash@4.17.20"]),
    "cand/deno.lock": lock(["lodash@4.17.20"]),
    "deno.json": CONFIG,
  };
  const deps = makeDeps(
    files,
    fakeOsv({}),
    {},
    undefined,
    () => Promise.reject(new Error("crates.io index consulted for deno.lock")),
  );
  const r = await runAdvisoryQualify(OPTIONS, deps);
  assertEquals(r.success, true, r.message);
  assertEquals(r.message, "advisory-qualify verdict: pass");
});

Deno.test("real versions parser cannot turn an empty listing into a passing retained yank", async () => {
  const text = cargoLock([SMALLVEC]);
  const files = { "base/Cargo.lock": text, "cand/Cargo.lock": text };
  for (
    const rows of [
      [],
      [{ num: "1.6.0", created_at: OLD, yanked: true }],
    ]
  ) {
    const deps = retentionDeps(files, YANKED_SMALLVEC, {});
    deps.osv.fetchCrateVersions = (name) =>
      fetchCrateVersions(
        name,
        () =>
          Promise.resolve(Response.json({
            versions: rows,
            meta: { total: rows.length, next_page: null },
          })),
      );
    const r = await runAdvisoryQualify(CARGO_OPTIONS, deps);
    assertEquals(r.success, rows.length === 1, r.message);
    assertStringIncludes(
      r.message,
      rows.length === 0
        ? "versions listing disagrees with crates.io index"
        : "no eligible replacement: no-patch",
    );
  }
});

Deno.test("an older release is judged by the manifest requirement: an allowed one fails, an excluded one passes", async () => {
  const text = cargoLock([SMALLVEC]);
  const listing = {
    "1.6.0": { publishedAt: OLD, yanked: true },
    "1.5.1": { publishedAt: OLD, yanked: false },
  };
  const run = (
    options: Partial<typeof CARGO_OPTIONS> & {
      manifests?: string;
    },
    manifest = '"1"',
  ) =>
    runAdvisoryQualify(
      { ...CARGO_OPTIONS, ...options },
      retentionDeps(
        {
          "base/Cargo.lock": text,
          "cand/Cargo.lock": text,
          "cand/Cargo.toml": appManifest(manifest),
        },
        YANKED_SMALLVEC,
        listing,
      ),
    );

  // Without the manifest the older release cannot be ruled out.
  const unknown = await run({});
  assertEquals(unknown.success, false);
  assertStringIncludes(
    unknown.message,
    "Cargo requirements not resolved for candidate 1.5.1: no Cargo.toml requirement on it from app@0.1.0",
  );

  // The manifest allows 1.5.1, so it is the replacement to update to.
  const allowed = await run({ manifests: "cand/Cargo.toml" });
  assertEquals(allowed.success, false);
  assertStringIncludes(
    allowed.message,
    "failure: retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.5.1",
  );

  // The manifest excludes 1.5.1, so no eligible replacement exists.
  const excluded = await run(
    { manifests: "cand/Cargo.toml" },
    '">=1.6.0, <2"',
  );
  assertEquals(excluded.success, true, excluded.message);
  assertStringIncludes(
    excluded.message,
    "no eligible replacement: incompatible, candidate 1.5.1",
  );
});

Deno.test("--manifest is refused for deno.lock and an unreadable manifest is refused for Cargo.lock", async () => {
  const text = cargoLock([SMALLVEC]);
  const missing = await runAdvisoryQualify(
    { ...CARGO_OPTIONS, manifests: "cand/Cargo.toml" },
    retentionDeps(
      { "base/Cargo.lock": text, "cand/Cargo.lock": text },
      YANKED_SMALLVEC,
      { "1.6.0": { publishedAt: OLD, yanked: true } },
    ),
  );
  assertEquals(missing.success, false);
  assertStringIncludes(
    missing.message,
    "advisory-qualify: cannot read Cargo manifest cand/Cargo.toml: ENOENT",
  );
  const denoRun = await runAdvisoryQualify(
    { ...OPTIONS, manifests: "cand/Cargo.toml" },
    makeDeps({ "deno.json": CONFIG }, fakeOsv({})),
  );
  assertEquals(denoRun.success, false);
  assertStringIncludes(
    denoRun.message,
    "--manifest is not allowed with deno.lock",
  );
});

/** The yanked smallvec 1.6.0 pin, offering `features`, as the sparse index records it. */
const pinnedWith = (features: Record<string, string[]>) =>
  indexOf({
    smallvec: {
      "1.6.0": {
        checksum: CRATE_CHECKSUM,
        yanked: true,
        dependencies: [],
        features,
      },
    },
  });

/** Run the gate with `app`'s manifest stating `entry` on smallvec. */
const runWithManifest = (
  entry: string,
  index: AdvisoryQualifyDeps["fetchCrateIndex"],
  listing: Record<string, { publishedAt: string; yanked: boolean }>,
  crates: string[] = [SMALLVEC],
) => {
  const text = cargoLock(crates);
  return runAdvisoryQualify(
    { ...CARGO_OPTIONS, manifests: "cand/Cargo.toml" },
    retentionDeps(
      {
        "base/Cargo.lock": text,
        "cand/Cargo.lock": text,
        "cand/Cargo.toml": appManifest(entry),
      },
      index,
      listing,
    ),
  );
};

Deno.test("a newer release is judged by the actual requirement: an exact pin excludes a newer patch, a broad range allows a newer major", async () => {
  const patch = {
    "1.6.0": { publishedAt: OLD, yanked: true },
    "1.6.1": { publishedAt: OLD, yanked: false },
  };
  // `=1.6.0` cannot take 1.6.1, though it is the same major and minor.
  const pinned = await runWithManifest('"=1.6.0"', YANKED_SMALLVEC, patch);
  assertEquals(pinned.success, true, pinned.message);
  assertStringIncludes(
    pinned.message,
    "no eligible replacement: incompatible, candidate 1.6.1",
  );
  // The same listing under a requirement that allows 1.6.1 must update.
  const caret = await runWithManifest('"1"', YANKED_SMALLVEC, patch);
  assertEquals(caret.success, false);
  assertStringIncludes(
    caret.message,
    "failure: retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.6.1",
  );

  const major = {
    "1.6.0": { publishedAt: OLD, yanked: true },
    "2.0.0": { publishedAt: OLD, yanked: false },
  };
  // `>=1, <3` allows 2.0.0, though it is another major.
  const broad = await runWithManifest('">=1, <3"', YANKED_SMALLVEC, major);
  assertEquals(broad.success, false);
  assertStringIncludes(
    broad.message,
    "failure: retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 2.0.0",
  );
  const narrow = await runWithManifest('"1"', YANKED_SMALLVEC, major);
  assertEquals(narrow.success, true, narrow.message);
  assertStringIncludes(
    narrow.message,
    "no eligible replacement: incompatible, candidate 2.0.0",
  );
});

Deno.test("a release without a feature the dependent requests is not a replacement, whatever the version range", async () => {
  const listing = {
    "1.6.0": { publishedAt: OLD, yanked: true },
    "1.5.1": { publishedAt: OLD, yanked: false },
  };
  const withFeature = '{ version = "1", features = ["new_feature"] }';
  // The pin offers the feature, the only older release does not: nothing to update to.
  const missing = await runWithManifest(
    withFeature,
    pinnedWith({ new_feature: [] }),
    listing,
  );
  assertEquals(missing.success, true, missing.message);
  assertStringIncludes(
    missing.message,
    "no eligible replacement: incompatible, candidate 1.5.1",
  );
  // Without the feature request, the same release is an eligible replacement.
  const plain = await runWithManifest(
    '"1"',
    pinnedWith({ new_feature: [] }),
    listing,
  );
  assertEquals(plain.success, false);
  assertStringIncludes(plain.message, "has an eligible replacement 1.5.1");
  // With the feature on the older release too, it is eligible again.
  const offered = await runWithManifest(
    withFeature,
    indexOf({
      smallvec: {
        "1.6.0": {
          checksum: CRATE_CHECKSUM,
          yanked: true,
          dependencies: [],
          features: { new_feature: [] },
        },
        "1.5.1": {
          checksum: CRATE_CHECKSUM,
          yanked: false,
          dependencies: [],
          features: { new_feature: [] },
        },
      },
    }),
    listing,
  );
  assertEquals(offered.success, false);
  assertStringIncludes(offered.message, "has an eligible replacement 1.5.1");
});

Deno.test("a release whose dependency the lockfile does not meet stays unknown rather than eligible", async () => {
  const listing = {
    "1.6.0": { publishedAt: OLD, yanked: true },
    "1.6.1": { publishedAt: OLD, yanked: false },
  };
  const needsBytes = (index: Record<string, CrateIndexEntry>) =>
    indexOf({
      smallvec: {
        "1.6.0": {
          checksum: CRATE_CHECKSUM,
          yanked: true,
          dependencies: [],
          features: {},
        },
        "1.6.1": {
          checksum: CRATE_CHECKSUM,
          yanked: false,
          dependencies: [{
            name: "bytes",
            req: "^1.5",
            kind: "normal",
            package: null,
          }],
          features: {},
        },
      },
      bytes: index,
    });
  const bytes = (version: string) => ({
    [version]: {
      checksum: CRATE_CHECKSUM,
      yanked: false,
      dependencies: [],
      features: {},
    },
  });
  // bytes 1.4.0 is locked: 1.6.1 would need another package, so it is unknown.
  const unmet = await runWithManifest(
    '"1"',
    needsBytes(bytes("1.4.0")),
    listing,
    [SMALLVEC, crateBlock("bytes", "1.4.0")],
  );
  assertEquals(unmet.success, false);
  assertStringIncludes(
    unmet.message,
    "cannot confirm whether retained yanked crates.io:smallvec@1.6.0 has an eligible replacement: Cargo requirements not resolved for candidate 1.6.1: its dependency bytes ^1.5 is not met by the lockfile's 1.4.0",
  );
  // bytes 1.5.0 is locked: replacing smallvec changes nothing else.
  const met = await runWithManifest(
    '"1"',
    needsBytes(bytes("1.5.0")),
    listing,
    [SMALLVEC, crateBlock("bytes", "1.5.0")],
  );
  assertEquals(met.success, false);
  assertStringIncludes(
    met.message,
    "failure: retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.6.1",
  );
});

Deno.test("a dep: reference hides the optional dependency's implicit Cargo feature", async () => {
  for (const explicit of [false, true]) {
    const features: Record<string, string[]> = { default: ["dep:bytes"] };
    if (explicit) features.bytes = ["dep:bytes"];
    const candidate = await runWithManifest(
      '{ version = "1", features = ["bytes"] }',
      indexOf({
        smallvec: {
          "1.6.0": {
            checksum: CRATE_CHECKSUM,
            yanked: true,
            dependencies: [],
            features: { bytes: [] },
          },
          "1.5.1": {
            checksum: CRATE_CHECKSUM,
            yanked: false,
            features,
            dependencies: [{
              name: "bytes",
              req: "1",
              kind: "normal",
              package: null,
              optional: true,
            }],
          },
        },
        bytes: {
          "1.0.0": {
            checksum: CRATE_CHECKSUM,
            yanked: false,
            dependencies: [],
            features: {},
          },
        },
      }),
      {
        "1.6.0": { publishedAt: OLD, yanked: true },
        "1.5.1": { publishedAt: OLD, yanked: false },
      },
      [SMALLVEC, crateBlock("bytes", "1.0.0")],
    );
    assertEquals(candidate.success, !explicit, candidate.message);
    assertStringIncludes(
      candidate.message,
      explicit
        ? "has an eligible replacement 1.5.1"
        : "no eligible replacement: incompatible",
    );
  }
});

Deno.test("an introduced version an advisory names as its fix passes inside the minimum age; a routine young bump still fails", async () => {
  const files = (version: string) => ({
    "base/deno.lock": lock(["lodash@4.17.20"]),
    "cand/deno.lock": lock([`lodash@${version}`]),
    "deno.json": CONFIG,
  });
  const times = {
    "4.17.20": "2026-01-01T00:00:00.000Z",
    "4.17.21": "2026-12-02T12:00:00.000Z",
    "4.17.22": "2026-12-02T12:00:00.000Z",
  };
  const withQuery = (answer: boolean): typeof fetch => {
    const base = fakeOsv(HITS, 200, FIXABLE_VULN);
    return ((input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith("/v1/query")
        ? answer
          ? Promise.resolve(Response.json({ vulns: [FIXABLE_VULN] }))
          : Promise.resolve(new Response("down", { status: 503 }))
        : base(input, init)) as typeof fetch;
  };
  const fix = await runAdvisoryQualify(
    OPTIONS,
    makeDeps(files("4.17.21"), withQuery(true), {}, times),
  );
  assertEquals(fix.success, true, fix.message);
  assertStringIncludes(
    fix.message,
    `admitted inside the 24h minimum dependency age: npm:lodash@4.17.21 is the fix named by ${GHSA}, so it skips the release-age quarantine as a security fix`,
  );

  const routine = await runAdvisoryQualify(
    OPTIONS,
    makeDeps(files("4.17.22"), withQuery(true), {}, times),
  );
  assertEquals(routine.success, false);
  assertStringIncludes(
    routine.message,
    "newly introduced npm:lodash@4.17.22 is younger than the 24h minimum dependency age",
  );

  // No answer from the advisory feed is no exemption: the quarantine holds.
  const unknown = await runAdvisoryQualify(
    OPTIONS,
    makeDeps(files("4.17.21"), withQuery(false), {}, times),
  );
  assertEquals(unknown.success, false);
  assertStringIncludes(
    unknown.message,
    "newly introduced npm:lodash@4.17.21 is younger than the 24h minimum dependency age",
  );
});
