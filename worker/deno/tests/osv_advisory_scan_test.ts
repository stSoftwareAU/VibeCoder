/**
 * Tests for osv_advisory_scan.ts — the structured OSV advisory scan (Issue #5717).
 *
 * The fake `fetch` answers api.osv.dev by URL and body using the shapes in
 * OSV's documented API (POST /v1/querybatch and GET /v1/vulns/{id}); no real
 * network is used.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  fetchCrateVersions,
  type OsvScanDeps,
  scanPackagesWithOsv,
} from "../lib/osv_advisory_scan.ts";
import type { LockPackage } from "../lib/deno_lock_inventory.ts";
import type { QualificationScan } from "../lib/advisory_lifecycle.ts";

const NOW = new Date("2026-12-03T00:00:00.000Z");
const GHSA = "GHSA-7p2c-4hm3-jw9x";
const GHSA_2 = "GHSA-9r5v-2mwq-8h6c";
const CVE = "CVE-2026-1234";
const OPTIONS = {
  inventory: "worker/deno/deno.lock",
  minimumAgeHoursFor: () => 24,
};

const pkg = (name: string, version: string): LockPackage => ({
  ecosystem: "npm",
  name,
  version,
});

const crate = (name: string, version: string): LockPackage => ({
  ecosystem: "crates.io",
  name,
  version,
});

const RUSTSEC = "RUSTSEC-2026-0009";

type CrateVersions = Record<string, { publishedAt: string; yanked: boolean }>;

/** An OSV vulnerability record with one npm affected entry. */
function vuln(
  id: string,
  name: string,
  events: Record<string, string>[],
  extra: Record<string, unknown> = {},
  ecosystem = "npm",
): Record<string, unknown> {
  return {
    id,
    aliases: [],
    database_specific: { severity: "HIGH" },
    affected: [{
      package: { ecosystem, name },
      ranges: [{ type: "SEMVER", events }],
    }],
    ...extra,
  };
}

interface FakeOsv {
  /** `name@version` (npm) or `crates.io:name@version` to advisory ids. */
  hits?: Record<string, string[]>;
  vulns?: Record<string, unknown>;
  querybatch?: (body: unknown) => Response;
  vulnResponse?: (id: string) => Response | undefined;
}

function fakeOsv(config: FakeOsv) {
  const fake = (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://api.osv.dev/v1/querybatch") {
      const body = JSON.parse(String(init?.body)) as {
        queries: {
          package: { ecosystem: string; name: string };
          version: string;
        }[];
      };
      // The real API rejects a batch of more than 1000 queries.
      if (body.queries.length > 1000) {
        return Promise.resolve(
          new Response("too many queries", { status: 400 }),
        );
      }
      if (config.querybatch) return Promise.resolve(config.querybatch(body));
      return Promise.resolve(Response.json({
        results: body.queries.map((q) => {
          // Hits are keyed by (ecosystem, name): a query naming the wrong
          // ecosystem finds nothing, as on the real service.
          const prefix = q.package.ecosystem === "npm"
            ? ""
            : `${q.package.ecosystem}:`;
          const ids = config.hits?.[`${prefix}${q.package.name}@${q.version}`];
          return ids ? { vulns: ids.map((id) => ({ id, modified: "x" })) } : {};
        }),
      }));
    }
    const prefix = "https://api.osv.dev/v1/vulns/";
    if (url.startsWith(prefix)) {
      const id = decodeURIComponent(url.slice(prefix.length));
      const override = config.vulnResponse?.(id);
      if (override) return Promise.resolve(override);
      const record = config.vulns?.[id];
      return Promise.resolve(
        record === undefined
          ? new Response("not found", { status: 404 })
          : Response.json(record),
      );
    }
    return Promise.reject(new Error(`unexpected URL ${url}`));
  };
  return { fetch: fake as typeof fetch };
}

function deps(
  fetchFn: typeof fetch,
  times: Record<string, Record<string, string>> = {},
  crates: Record<string, CrateVersions> = {},
): OsvScanDeps {
  return {
    fetch: fetchFn,
    fetchTimeData: (name) =>
      name in times
        ? Promise.resolve(times[name]!)
        : Promise.reject(new Error(`registry down for ${name}`)),
    fetchCrateVersions: (name) =>
      name in crates
        ? Promise.resolve(crates[name]!)
        : Promise.reject(new Error(`crates.io down for ${name}`)),
    now: NOW,
  };
}

function failedReason(scan: QualificationScan): string {
  assertEquals(scan.kind, "failed");
  return scan.kind === "failed" ? scan.reason : "";
}

Deno.test("scan with no packages is complete even when OSV is down", async () => {
  const osv = fakeOsv({
    querybatch: () => new Response("down", { status: 503 }),
  });
  const scan = await scanPackagesWithOsv([], OPTIONS, deps(osv.fetch));
  assertEquals(scan, { kind: "complete", findings: [] });
});

Deno.test("scan with no vulnerabilities is complete and empty", async () => {
  const osv = fakeOsv({});
  const scan = await scanPackagesWithOsv(
    [pkg("left-pad", "1.3.0")],
    OPTIONS,
    deps(osv.fetch),
  );
  assertEquals(scan, { kind: "complete", findings: [] });
});

Deno.test("malformed OSV range events cannot qualify as confirmed no-patch", async () => {
  // OSV schema: events are non-empty, contain introduced, and name one event kind.
  const cases: Record<string, string>[][] = [[], [{}], [{ fixed: "4.17.21" }], [
    {
      introduced: "0",
      fixed: "4.17.21",
    },
  ], [{ introduced: "0" }, { typo: "4.17.21" }]];
  for (const events of cases) {
    const osv = fakeOsv({
      hits: { "lodash@4.17.20": [GHSA] },
      vulns: { [GHSA]: vuln(GHSA, "lodash", events) },
    });
    const result = await scanPackagesWithOsv(
      [pkg("lodash", "4.17.20")],
      OPTIONS,
      deps(osv.fetch, { lodash: { "4.17.21": "2026-01-01T00:00:00Z" } }),
    );
    assertStringIncludes(failedReason(result), "affected[0].ranges[0].events");
  }
  const valid = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA] },
    vulns: { [GHSA]: vuln(GHSA, "lodash", [{ introduced: "0" }]) },
  });
  const result = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(valid.fetch),
  );
  assertEquals(result.kind, "complete");
  if (result.kind === "complete") {
    assertEquals(result.findings[0]!.suitability, {
      kind: "no-suitable-fix",
      reason: "no-patch",
      candidate: null,
      candidatePublishedAt: null,
      eligibleAt: null,
    });
  }
});

Deno.test("an old eligible fix is suitable, with severity and source details", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA] },
    vulns: {
      [GHSA]: vuln(
        GHSA,
        "lodash",
        [{ introduced: "0" }, { fixed: "4.17.21" }],
        {
          aliases: [CVE],
        },
      ),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch, { lodash: { "4.17.21": "2026-11-01T00:00:00.000Z" } }),
  );
  assertEquals(scan, {
    kind: "complete",
    findings: [{
      group: {
        dependencyKey: "npm:lodash",
        aliases: [CVE, GHSA],
        resolvedVersions: ["4.17.20"],
        inventories: ["worker/deno/deno.lock"],
        severity: "high",
        sourceUrls: [`https://osv.dev/vulnerability/${GHSA}`],
        sources: ["osv"],
        knownExploited: false,
      },
      suitability: {
        kind: "suitable",
        version: "4.17.21",
        publishedAt: "2026-11-01T00:00:00.000Z",
        via: "age-eligible",
      },
    }],
  });
});

Deno.test("a fix younger than the minimum age is no-suitable-fix too-young", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA] },
    vulns: {
      [GHSA]: vuln(GHSA, "lodash", [{ introduced: "0" }, { fixed: "4.17.21" }]),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch, { lodash: { "4.17.21": "2026-12-02T12:00:00.000Z" } }),
  );
  assertEquals(scan.kind === "complete" && scan.findings[0]?.suitability, {
    kind: "no-suitable-fix",
    reason: "too-young",
    candidate: "4.17.21",
    candidatePublishedAt: "2026-12-02T12:00:00.000Z",
    eligibleAt: "2026-12-03T12:00:00.000Z",
  });
});

Deno.test("an advisory with no fixed event is no-suitable-fix no-patch and needs no registry lookup", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA] },
    vulns: { [GHSA]: vuln(GHSA, "lodash", [{ introduced: "0" }]) },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch), // fetchTimeData would reject; a lookup would turn this into unknown
  );
  assertEquals(scan.kind === "complete" && scan.findings[0]?.suitability, {
    kind: "no-suitable-fix",
    reason: "no-patch",
    candidate: null,
    candidatePublishedAt: null,
    eligibleAt: null,
  });
});

Deno.test("a fix only in a newer major is no-suitable-fix incompatible", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA] },
    vulns: {
      [GHSA]: vuln(GHSA, "lodash", [{ introduced: "0" }, { fixed: "5.0.0" }]),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch, { lodash: { "5.0.0": "2026-10-01T00:00:00.000Z" } }),
  );
  assertEquals(scan.kind === "complete" && scan.findings[0]?.suitability, {
    kind: "no-suitable-fix",
    reason: "incompatible",
    candidate: "5.0.0",
    candidatePublishedAt: "2026-10-01T00:00:00.000Z",
    eligibleAt: null,
  });
});

Deno.test("a fix older than the resolved version is not a candidate", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA] },
    vulns: {
      [GHSA]: vuln(GHSA, "lodash", [
        { introduced: "3.0.0" },
        { fixed: "3.10.1" },
        { introduced: "4.0.0" },
      ]),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch),
  );
  assertEquals(
    scan.kind === "complete" && scan.findings[0]?.suitability.kind,
    "no-suitable-fix",
  );
});

Deno.test("a registry time-data rejection with a minimum age gives unknown", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA] },
    vulns: {
      [GHSA]: vuln(GHSA, "lodash", [{ introduced: "0" }, { fixed: "4.17.21" }]),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch), // rejects
  );
  assertEquals(scan.kind === "complete" && scan.findings[0]?.suitability, {
    kind: "unknown",
    reason:
      "publication dates unavailable for lodash: registry down for lodash",
  });
});

Deno.test("an advisory that does not name the package gives unknown fix status", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA] },
    vulns: {
      [GHSA]: vuln(GHSA, "some-other-package", [{ introduced: "0" }, {
        fixed: "1.0.1",
      }]),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch),
  );
  assertEquals(scan.kind === "complete" && scan.findings[0]?.suitability, {
    kind: "unknown",
    reason: "patch status unknown",
  });
});

Deno.test("HTTP 500 from querybatch fails the scan naming the status", async () => {
  const osv = fakeOsv({
    querybatch: () => new Response("boom", { status: 500 }),
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch),
  );
  assertEquals(failedReason(scan), "OSV querybatch returned HTTP 500");
});

Deno.test("HTTP 404 from a vulnerability record fails the scan naming the status and id", async () => {
  const osv = fakeOsv({ hits: { "lodash@4.17.20": [GHSA] } });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch),
  );
  assertEquals(
    failedReason(scan),
    `OSV vulnerability ${GHSA} returned HTTP 404`,
  );
});

Deno.test("a network rejection fails the scan with the error message", async () => {
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps((() => Promise.reject(new Error("connection reset"))) as typeof fetch),
  );
  assertEquals(
    failedReason(scan),
    "OSV querybatch request failed: connection reset",
  );
});

Deno.test("malformed JSON fails the scan", async () => {
  const osv = fakeOsv({ querybatch: () => new Response("{not json") });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch),
  );
  assert(
    failedReason(scan).startsWith("OSV querybatch body is not valid JSON"),
  );
});

Deno.test("a body without results fails the scan as malformed", async () => {
  const osv = fakeOsv({ querybatch: () => Response.json({}) });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch),
  );
  assertEquals(failedReason(scan), "OSV querybatch is malformed: results");
});

Deno.test("a results length mismatch fails the scan", async () => {
  const osv = fakeOsv({ querybatch: () => Response.json({ results: [{}] }) });
  const scan = await scanPackagesWithOsv(
    [pkg("a", "1.0.0"), pkg("b", "1.0.0")],
    OPTIONS,
    deps(osv.fetch),
  );
  assertEquals(
    failedReason(scan),
    "OSV querybatch returned 1 results for 2 queries",
  );
});

Deno.test("a next_page_token fails the scan as unsupported", async () => {
  const osv = fakeOsv({
    querybatch: () =>
      Response.json({
        results: [{
          vulns: [{ id: GHSA, modified: "x" }],
          next_page_token: "t",
        }],
      }),
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch),
  );
  assert(failedReason(scan).includes("next_page_token"));
  assert(failedReason(scan).includes("not supported"));
});

Deno.test("a malicious-package MAL- record fails the scan naming the id and package", async () => {
  const osv = fakeOsv({
    hits: { "evil-pkg@1.0.0": ["MAL-2026-0001"] },
    vulns: {
      "MAL-2026-0001": vuln("MAL-2026-0001", "evil-pkg", [{ introduced: "0" }]),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("evil-pkg", "1.0.0")],
    OPTIONS,
    deps(osv.fetch),
  );
  const reason = failedReason(scan);
  assert(reason.includes("MAL-2026-0001"));
  assert(reason.includes("evil-pkg@1.0.0"));
});

Deno.test("the same advisory on two versions of a package is one group with both versions", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.19": [GHSA], "lodash@4.17.20": [GHSA] },
    vulns: { [GHSA]: vuln(GHSA, "lodash", [{ introduced: "0" }]) },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.19"), pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch),
  );
  assert(scan.kind === "complete");
  assertEquals(scan.findings.length, 1);
  assertEquals(scan.findings[0]!.group.resolvedVersions, [
    "4.17.19",
    "4.17.20",
  ]);
});

Deno.test("a GHSA and a CVE record that reference each other dedupe to one group", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA, CVE] },
    vulns: {
      [GHSA]: vuln(GHSA, "lodash", [{ introduced: "0" }], { aliases: [CVE] }),
      [CVE]: vuln(CVE, "lodash", [{ introduced: "0" }], { aliases: [GHSA] }),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch),
  );
  assert(scan.kind === "complete");
  assertEquals(scan.findings.length, 1);
  assertEquals(scan.findings[0]!.group.aliases, [CVE, GHSA]);
});

Deno.test("a suitable member outranks a no-patch member in the same group", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA, GHSA_2] },
    vulns: {
      [GHSA]: vuln(
        GHSA,
        "lodash",
        [{ introduced: "0" }, { fixed: "4.17.21" }],
        {
          aliases: [CVE],
        },
      ),
      [GHSA_2]: vuln(GHSA_2, "lodash", [{ introduced: "0" }], {
        aliases: [CVE],
      }),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch, { lodash: { "4.17.21": "2026-11-01T00:00:00.000Z" } }),
  );
  assert(scan.kind === "complete");
  assertEquals(scan.findings.length, 1);
  // GHSA is suitable, GHSA_2 is no-patch; suitable outranks no-suitable-fix.
  assertEquals(scan.findings[0]!.suitability.kind, "suitable");
});

Deno.test("1001 packages scan completely against an OSV that rejects batches over 1000", async () => {
  const osv = fakeOsv({
    hits: { "pkg-1000@1.0.0": [GHSA] },
    vulns: { [GHSA]: vuln(GHSA, "pkg-1000", [{ introduced: "0" }]) },
  });
  const packages = Array.from(
    { length: 1001 },
    (_, i) => pkg(`pkg-${i}`, "1.0.0"),
  );
  const scan = await scanPackagesWithOsv(packages, OPTIONS, deps(osv.fetch));
  assert(scan.kind === "complete");
  assertEquals(scan.findings.length, 1);
  assertEquals(scan.findings[0]!.group.dependencyKey, "npm:pkg-1000");
  assertEquals(scan.findings[0]!.suitability.kind, "no-suitable-fix");
});

Deno.test("an unknown member outranks a suitable member in the same group", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA, GHSA_2] },
    vulns: {
      [GHSA]: vuln(
        GHSA,
        "lodash",
        [{ introduced: "0" }, { fixed: "4.17.21" }],
        { aliases: [CVE] },
      ),
      [GHSA_2]: vuln(GHSA_2, "other-package", [{ introduced: "0" }, {
        fixed: "9.9.9",
      }], {
        aliases: [CVE],
      }),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch, { lodash: { "4.17.21": "2026-11-01T00:00:00.000Z" } }),
  );
  assert(scan.kind === "complete");
  assertEquals(scan.findings.length, 1);
  assertEquals(scan.findings[0]!.suitability, {
    kind: "unknown",
    reason: "patch status unknown",
  });
});

const crateVuln = (
  name: string,
  events: Record<string, string>[],
  extra: Record<string, unknown> = {},
) => vuln(RUSTSEC, name, events, extra, "crates.io");

const FIX_EVENTS: Record<string, string>[] = [{ introduced: "0" }, {
  fixed: "0.3.55",
}];

Deno.test("a crates.io hit is found under the crates.io ecosystem and keyed crates.io:<name> with the RUSTSEC id kept", async () => {
  const osv = fakeOsv({
    hits: { "crates.io:time@0.3.40": [RUSTSEC] },
    vulns: { [RUSTSEC]: crateVuln("time", FIX_EVENTS, { aliases: [CVE] }) },
  });
  const scan = await scanPackagesWithOsv(
    [crate("time", "0.3.40")],
    OPTIONS,
    deps(osv.fetch, {}, {
      time: {
        "0.3.55": { publishedAt: "2026-08-01T08:08:34Z", yanked: false },
      },
    }),
  );
  assert(scan.kind === "complete");
  assertEquals(scan.findings.length, 1);
  assertEquals(scan.findings[0]!.group.dependencyKey, "crates.io:time");
  assertEquals(scan.findings[0]!.group.aliases, [CVE, RUSTSEC]);
});

Deno.test("a name vulnerable only under npm yields no finding for the crates.io package", async () => {
  const osv = fakeOsv({
    hits: { "time@0.3.40": [GHSA] }, // npm hit only
    vulns: { [GHSA]: vuln(GHSA, "time", FIX_EVENTS) },
  });
  const scan = await scanPackagesWithOsv(
    [crate("time", "0.3.40")],
    OPTIONS,
    deps(osv.fetch),
  );
  assert(scan.kind === "complete");
  assertEquals(scan.findings.length, 0);
});

Deno.test("a crates.io fix is unknown when its yanked status cannot be established, even at minimum age 0", async () => {
  const osv = fakeOsv({
    hits: { "crates.io:time@0.3.40": [RUSTSEC] },
    vulns: { [RUSTSEC]: crateVuln("time", FIX_EVENTS) },
  });
  const zeroAge = { ...OPTIONS, minimumAgeHoursFor: () => 0 };
  const kindFor = async (crates: Record<string, CrateVersions>) => {
    const scan = await scanPackagesWithOsv(
      [crate("time", "0.3.40")],
      zeroAge,
      deps(osv.fetch, {}, crates),
    );
    assert(scan.kind === "complete");
    return scan.findings[0]!.suitability.kind;
  };
  // Fixed version absent from the returned map.
  assertEquals(
    await kindFor({
      time: { "0.3.1": { publishedAt: "2026-01-01T00:00:00Z", yanked: false } },
    }),
    "unknown",
  );
  // Lookup rejected (no entry for the crate in the fake).
  assertEquals(await kindFor({}), "unknown");
  // Positive control: present and not yanked.
  assertEquals(
    await kindFor({
      time: {
        "0.3.55": { publishedAt: "2026-08-01T08:08:34Z", yanked: false },
      },
    }),
    "suitable",
  );
});

Deno.test("a crates.io patched advisory with an age-eligible fix is suitable", async () => {
  const osv = fakeOsv({
    hits: { "crates.io:time@0.3.40": [RUSTSEC] },
    vulns: { [RUSTSEC]: crateVuln("time", FIX_EVENTS) },
  });
  const scan = await scanPackagesWithOsv(
    [crate("time", "0.3.40")],
    OPTIONS,
    deps(osv.fetch, {}, {
      time: {
        "0.3.55": { publishedAt: "2026-08-01T08:08:34Z", yanked: false },
      },
    }),
  );
  assertEquals(scan.kind === "complete" && scan.findings[0]?.suitability, {
    kind: "suitable",
    version: "0.3.55",
    publishedAt: "2026-08-01T08:08:34Z",
    via: "age-eligible",
  });
});

Deno.test("a crates.io fix younger than the minimum age is no-suitable-fix too-young", async () => {
  const osv = fakeOsv({
    hits: { "crates.io:time@0.3.40": [RUSTSEC] },
    vulns: { [RUSTSEC]: crateVuln("time", FIX_EVENTS) },
  });
  const scan = await scanPackagesWithOsv(
    [crate("time", "0.3.40")],
    OPTIONS,
    deps(osv.fetch, {}, {
      time: {
        "0.3.55": { publishedAt: "2026-12-02T12:00:00.000Z", yanked: false },
      },
    }),
  );
  assertEquals(scan.kind === "complete" && scan.findings[0]?.suitability, {
    kind: "no-suitable-fix",
    reason: "too-young",
    candidate: "0.3.55",
    candidatePublishedAt: "2026-12-02T12:00:00.000Z",
    eligibleAt: "2026-12-03T12:00:00.000Z",
  });
});

Deno.test("a yanked newer crates.io fix is skipped for an older non-yanked eligible fix", async () => {
  const osv = fakeOsv({
    hits: { "crates.io:time@0.3.40": [RUSTSEC] },
    vulns: {
      [RUSTSEC]: crateVuln("time", [
        { introduced: "0" },
        { fixed: "0.3.45" },
        { fixed: "0.3.50" },
      ]),
    },
  });
  const scan = await scanPackagesWithOsv(
    [crate("time", "0.3.40")],
    OPTIONS,
    deps(osv.fetch, {}, {
      time: {
        "0.3.45": { publishedAt: "2026-07-01T00:00:00Z", yanked: false },
        "0.3.50": { publishedAt: "2026-08-01T00:00:00Z", yanked: true },
      },
    }),
  );
  const suitability = scan.kind === "complete"
    ? scan.findings[0]?.suitability
    : undefined;
  assert(suitability?.kind === "suitable");
  assertEquals(suitability.version, "0.3.45");
});

Deno.test("a crates.io fix that is only yanked is no-suitable-fix incompatible", async () => {
  const osv = fakeOsv({
    hits: { "crates.io:time@0.3.40": [RUSTSEC] },
    vulns: { [RUSTSEC]: crateVuln("time", FIX_EVENTS) },
  });
  const scan = await scanPackagesWithOsv(
    [crate("time", "0.3.40")],
    OPTIONS,
    deps(osv.fetch, {}, {
      time: { "0.3.55": { publishedAt: "2026-08-01T08:08:34Z", yanked: true } },
    }),
  );
  const suitability = scan.kind === "complete"
    ? scan.findings[0]?.suitability
    : undefined;
  assert(suitability?.kind === "no-suitable-fix");
  assertEquals(suitability.reason, "incompatible");
});

Deno.test("an npm-only affected entry does not apply to a crates.io package of the same name", async () => {
  const osv = fakeOsv({
    hits: { "crates.io:time@0.3.40": [RUSTSEC] },
    vulns: { [RUSTSEC]: vuln(RUSTSEC, "time", FIX_EVENTS) }, // npm entry only
  });
  const scan = await scanPackagesWithOsv(
    [crate("time", "0.3.40")],
    OPTIONS,
    deps(osv.fetch), // a crates.io lookup would reject and change the reason
  );
  assertEquals(scan.kind === "complete" && scan.findings[0]?.suitability, {
    kind: "unknown",
    reason: "patch status unknown",
  });
});

Deno.test("a crates.io registry rejection gives unknown naming the crate and the error", async () => {
  const osv = fakeOsv({
    hits: { "crates.io:time@0.3.40": [RUSTSEC] },
    vulns: { [RUSTSEC]: crateVuln("time", FIX_EVENTS) },
  });
  const scan = await scanPackagesWithOsv(
    [crate("time", "0.3.40")],
    OPTIONS,
    deps(osv.fetch),
  );
  assertEquals(scan.kind === "complete" && scan.findings[0]?.suitability, {
    kind: "unknown",
    reason: "publication dates unavailable for time: crates.io down for time",
  });
});

Deno.test("npm and crates.io packages in one scan both produce correctly keyed findings", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA], "crates.io:time@0.3.40": [RUSTSEC] },
    vulns: {
      [GHSA]: vuln(GHSA, "lodash", [{ introduced: "0" }, { fixed: "4.17.21" }]),
      [RUSTSEC]: crateVuln("time", FIX_EVENTS),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20"), crate("time", "0.3.40")],
    OPTIONS,
    deps(
      osv.fetch,
      { lodash: { "4.17.21": "2026-11-01T00:00:00.000Z" } },
      {
        time: {
          "0.3.55": { publishedAt: "2026-08-01T08:08:34Z", yanked: false },
        },
      },
    ),
  );
  assert(scan.kind === "complete");
  assertEquals(
    scan.findings.map((f) => [f.group.dependencyKey, f.suitability.kind])
      .sort(),
    [["crates.io:time", "suitable"], ["npm:lodash", "suitable"]],
  );
});

function cratesPage(
  versions: { num: string; created_at: string; yanked: boolean }[],
  total: number,
  nextPage: string | null,
): Response {
  return Response.json({
    versions,
    meta: { total, next_page: nextPage },
  });
}

const UA_PREFIX = "https://crates.io/api/v1/crates/time/versions";

Deno.test("fetchCrateVersions follows next_page and keeps yanked flags against a service that needs a VibeCoder user-agent", async () => {
  const fake = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    // crates.io refuses anonymous crawlers.
    if (
      !(new Headers(init?.headers).get("user-agent") ?? "").includes(
        "VibeCoder",
      )
    ) {
      return Promise.resolve(new Response("forbidden", { status: 403 }));
    }
    if (url === `${UA_PREFIX}?per_page=100`) {
      return Promise.resolve(cratesPage(
        [{ num: "0.3.55", created_at: "2026-08-01T00:00:00Z", yanked: false }],
        2,
        "?per_page=100&seek=abc",
      ));
    }
    // Page 2 exists only at the next_page query returned by page 1.
    if (url === `${UA_PREFIX}?per_page=100&seek=abc`) {
      return Promise.resolve(cratesPage(
        [{ num: "0.3.54", created_at: "2026-07-01T00:00:00Z", yanked: true }],
        2,
        null,
      ));
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  }) as typeof fetch;
  assertEquals(await fetchCrateVersions("time", fake), {
    "0.3.55": { publishedAt: "2026-08-01T00:00:00Z", yanked: false },
    "0.3.54": { publishedAt: "2026-07-01T00:00:00Z", yanked: true },
  });
});

const oneVersion = [
  { num: "0.3.55", created_at: "2026-08-01T00:00:00Z", yanked: false },
];

const respondWith = (make: () => Response): typeof fetch =>
  (() => Promise.resolve(make())) as typeof fetch;

Deno.test("fetchCrateVersions throws on HTTP 404 naming the status and crate", async () => {
  await assertRejects(
    () =>
      fetchCrateVersions(
        "time",
        respondWith(() => new Response("nope", { status: 404 })),
      ),
    Error,
    "crates.io versions for time: HTTP 404",
  );
});

Deno.test("fetchCrateVersions throws when the body is not valid JSON", async () => {
  await assertRejects(
    () => fetchCrateVersions("time", respondWith(() => new Response("<html>"))),
    Error,
    "crates.io versions for time: body is not valid JSON",
  );
});

Deno.test("fetchCrateVersions throws on a malformed version entry", async () => {
  await assertRejects(
    () =>
      fetchCrateVersions(
        "time",
        respondWith(() =>
          Response.json({ versions: [{ num: "1.0.0" }], meta: { total: 1 } })
        ),
      ),
    Error,
    "malformed body: versions[0]",
  );
});

Deno.test("fetchCrateVersions throws when meta.total is missing", async () => {
  await assertRejects(
    () =>
      fetchCrateVersions(
        "time",
        respondWith(() => Response.json({ versions: oneVersion, meta: {} })),
      ),
    Error,
    "malformed body: meta.total",
  );
});

Deno.test("fetchCrateVersions throws when meta.next_page is not a query string", async () => {
  await assertRejects(
    () =>
      fetchCrateVersions(
        "time",
        respondWith(() =>
          Response.json({
            versions: oneVersion,
            meta: { total: 1, next_page: 7 },
          })
        ),
      ),
    Error,
    "malformed body: meta.next_page",
  );
});

Deno.test("fetchCrateVersions throws after more than 50 pages", async () => {
  await assertRejects(
    () =>
      fetchCrateVersions(
        "time",
        respondWith(() => cratesPage(oneVersion, 1000, "?per_page=100&seek=x")),
      ),
    Error,
    "more than 50 pages",
  );
});

Deno.test("fetchCrateVersions throws when the collected count differs from meta.total", async () => {
  const error = await fetchCrateVersions(
    "time",
    respondWith(() => cratesPage(oneVersion, 135, null)),
  ).then(() => "", (e: Error) => e.message);
  assertStringIncludes(error, "time");
  assertStringIncludes(error, "collected 1 versions but meta.total is 135");
});

Deno.test("fetchCrateVersions rejects an invalid crate name without a request", async () => {
  // A request would surface the fake's error instead of the refusal.
  const fake =
    (() => Promise.reject(new Error("must not be called"))) as typeof fetch;
  await assertRejects(
    () => fetchCrateVersions("../evil", fake),
    Error,
    "invalid crate name",
  );
});

Deno.test("fetchCrateVersions rejects an oversized page and cancels its stream", async () => {
  let cancelled = false;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  await assertRejects(
    () => fetchCrateVersions("time", respondWith(() => response)),
    Error,
    "crates.io versions for time: Response body exceeded the 1048576-byte limit",
  );
  assertEquals(cancelled, true);
});

Deno.test("fetchCrateVersions refuses a body without a versions array", async () => {
  for (const body of [null, {}, { versions: {} }]) {
    await assertRejects(
      () =>
        fetchCrateVersions(
          "time",
          respondWith(() => Response.json(body)),
        ),
      Error,
      "crates.io versions for time: malformed body: versions",
    );
  }
});

Deno.test("the scanner selects the newest eligible registry patch beyond the first fixed boundary", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA] },
    vulns: {
      [GHSA]: vuln(GHSA, "lodash", [{ introduced: "0" }, { fixed: "4.17.21" }]),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch, {
      lodash: {
        "4.17.21": "2026-11-20T00:00:00Z",
        "4.17.22": "2026-11-01T00:00:00Z",
        "4.17.23": "2026-12-02T12:00:00Z",
      },
    }),
  );
  assertEquals(scan.kind === "complete" && scan.findings[0]?.suitability, {
    kind: "suitable",
    version: "4.17.22",
    publishedAt: "2026-11-01T00:00:00Z",
    via: "age-eligible",
  });
});

Deno.test("candidate verification excludes a later vulnerable release and keeps a safe eligible patch", async () => {
  const osv = fakeOsv({
    hits: { "lodash@4.17.20": [GHSA], "lodash@4.17.22": [GHSA_2] },
    vulns: {
      [GHSA]: vuln(GHSA, "lodash", [{ introduced: "0" }, { fixed: "4.17.21" }]),
    },
  });
  const scan = await scanPackagesWithOsv(
    [pkg("lodash", "4.17.20")],
    OPTIONS,
    deps(osv.fetch, {
      lodash: {
        "4.17.21": "2026-12-02T12:00:00Z",
        "4.17.22": "2026-11-01T00:00:00Z",
        "4.17.23": "2026-11-20T00:00:00Z",
      },
    }),
  );
  assertEquals(scan.kind === "complete" && scan.findings[0]?.suitability, {
    kind: "suitable",
    version: "4.17.23",
    publishedAt: "2026-11-20T00:00:00Z",
    via: "age-eligible",
  });
});

Deno.test("a candidate verification outage fails after the installed version and advisory were read", async () => {
  for (const unavailable of [true, false]) {
    let recordRead = false;
    const osv = fakeOsv({
      querybatch: (body) => {
        const queries = (body as { queries: { version: string }[] }).queries;
        if (queries.every((q) => q.version === "4.17.20")) {
          return Response.json({
            results: queries.map(() => ({ vulns: [{ id: GHSA }] })),
          });
        }
        return unavailable
          ? new Response("unavailable", { status: 503 })
          : Response.json({ results: queries.map(() => ({})) });
      },
      vulns: {
        [GHSA]: vuln(GHSA, "lodash", [{ introduced: "0" }, {
          fixed: "4.17.21",
        }]),
      },
      vulnResponse: () => {
        recordRead = true;
        return undefined;
      },
    });
    const scan = await scanPackagesWithOsv(
      [pkg("lodash", "4.17.20")],
      OPTIONS,
      deps(osv.fetch, { lodash: { "4.17.21": "2026-11-01T00:00:00Z" } }),
    );
    assertEquals(recordRead, true);
    if (unavailable) {
      assertEquals(failedReason(scan), "OSV querybatch returned HTTP 503");
    } else {assertEquals(
        scan.kind === "complete" && scan.findings[0]?.suitability.kind,
        "suitable",
      );}
  }
});
