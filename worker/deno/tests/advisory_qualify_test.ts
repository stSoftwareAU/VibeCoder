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
import {
  type AdvisoryQualifyDeps,
  minimumAgeResolverFromConfig,
  runAdvisoryQualify,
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
    if (url.endsWith(`/vulns/${GHSA}`)) {
      return Promise.resolve(Response.json(vuln));
    }
    return Promise.reject(new Error(`unexpected URL ${url}`));
  }) as typeof fetch;
}

function makeDeps(
  files: Record<string, string>,
  osvFetch: typeof fetch,
  appended: Record<string, string> = {},
  times?: Record<string, string>,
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
      now: NOW,
    },
  };
}

const OPTIONS = {
  baseLock: "base.lock",
  candidateLock: "cand.lock",
  config: "deno.json",
  inventory: "worker/deno/deno.lock",
};
const HITS = { "lodash@4.17.20": [GHSA] };

Deno.test("unchanged unfixable exposure passes and is reported as a tracked risk", async () => {
  const files = {
    "base.lock": lock(["lodash@4.17.20"]),
    "cand.lock": lock(["lodash@4.17.20"]),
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
    "base.lock": lock(["lodash@4.17.20"]),
    "cand.lock": lock(["lodash@4.17.20"]),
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

Deno.test("a registry outage fails the gate naming the cause", async () => {
  const files = {
    "base.lock": lock(["lodash@4.17.20"]),
    "cand.lock": lock(["lodash@4.17.20"]),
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
    "base.lock": lock([]),
    "cand.lock": lock(["lodash@4.17.20"]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv(HITS)));
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "verdict: fail");
  assertStringIncludes(r.message, "new or increased exposure for npm:lodash");
});

Deno.test("an unreadable base lock fails naming the read error", async () => {
  const files = { "cand.lock": lock([]), "deno.json": CONFIG };
  const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv({})));
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "base advisory scan failed");
  assertStringIncludes(r.message, "ENOENT: no such file base.lock");
});

Deno.test("a malformed candidate lock fails", async () => {
  const files = {
    "base.lock": lock([]),
    "cand.lock": "{not json",
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv({})));
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "candidate advisory scan failed");
  assertStringIncludes(r.message, "deno.lock is not valid JSON");
});

Deno.test("an OSV HTTP 503 fails the gate", async () => {
  const files = {
    "base.lock": lock(["lodash@4.17.20"]),
    "cand.lock": lock(["lodash@4.17.20"]),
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
    "base.lock": lock([], ["@std/path@1.0.0"]),
    "cand.lock": lock([], ["@std/path@1.0.0", "@std/fs@1.0.0"]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv({})));
  assertEquals(r.success, true);
  assertStringIncludes(
    r.message,
    "2 JSR packages are not covered by any advisory feed and were not scanned",
  );
});

Deno.test("the report is appended to the summary file", async () => {
  const appended: Record<string, string> = {};
  const files = {
    "base.lock": lock([]),
    "cand.lock": lock([], ["@std/path@1.0.0"]),
    "deno.json": CONFIG,
  };
  const r = await runAdvisoryQualify(
    { ...OPTIONS, summaryFile: "summary.md" },
    makeDeps(files, fakeOsv({}), appended),
  );
  assertEquals(r.success, true);
  const summary = appended["summary.md"] ?? "";
  assertStringIncludes(summary, "- advisory-qualify verdict: pass");
  assertStringIncludes(summary, "1 JSR packages are not covered");
});

Deno.test("the summary file report has secrets redacted and the rest kept", async () => {
  const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
  const appended: Record<string, string> = {};
  const files = {
    "base.lock": lock([]),
    "cand.lock": lock([], ["@std/path@1.0.0"]),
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
  assertStringIncludes(summary, "1 JSR packages are not covered");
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
    "base.lock": lock([]),
    "cand.lock": lock([]),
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
      "base.lock": base,
      "cand.lock": candidate,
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
      "base.lock": graph("peerA", false),
      "cand.lock": candidate,
      "deno.json": CONFIG,
    };
    const r = await runAdvisoryQualify(OPTIONS, makeDeps(files, fakeOsv(HITS)));
    assertEquals(r.success, false);
    assertStringIncludes(r.message, "new or increased exposure for npm:lodash");
  }
});
