/**
 * Tests for quarantine_exemption.ts and the OSV fix lookup behind it: a
 * version an advisory names as its fix, or one that replaces a yanked
 * crates.io release, skips the release-age quarantine; a routine bump, a
 * yanked fix and any failed lookup do not.
 *
 * Australian English used throughout (behaviour, organisation, etc.).
 */
import { assertEquals, assertRejects } from "@std/assert";
import {
  describeQuarantineExemption,
  findQuarantineExemption,
  type QuarantineExemptionDeps,
} from "../lib/quarantine_exemption.ts";
import { fetchAdvisoryFixedVersions } from "../lib/osv_advisory_scan.ts";

const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-12-08T23:00:00.000Z";

function deps(
  fixes: Record<string, string[]> | Error,
  listing: Record<string, { publishedAt: string; yanked: boolean }> | Error =
    {},
): QuarantineExemptionDeps {
  return {
    advisoryFixes: () =>
      fixes instanceof Error
        ? Promise.reject(fixes)
        : Promise.resolve(new Map(Object.entries(fixes))),
    crateVersions: () =>
      listing instanceof Error
        ? Promise.reject(listing)
        : Promise.resolve(listing),
  };
}

Deno.test("a version an advisory names as its fix is exempt", async () => {
  assertEquals(
    await findQuarantineExemption(
      { ecosystem: "npm", name: "lodash", version: "4.17.21", replaced: [] },
      deps({ "4.17.21": ["GHSA-b", "GHSA-a"] }),
    ),
    { kind: "advisory-fix", advisories: ["GHSA-a", "GHSA-b"] },
  );
});

Deno.test("a routine bump that no advisory names is not exempt", async () => {
  assertEquals(
    await findQuarantineExemption(
      { ecosystem: "npm", name: "lodash", version: "4.17.22", replaced: [] },
      deps({ "4.17.21": ["GHSA-a"] }),
    ),
    null,
  );
});

Deno.test("a release replacing a yanked crate is exempt without an advisory", async () => {
  assertEquals(
    await findQuarantineExemption(
      {
        ecosystem: "crates.io",
        name: "serde",
        version: "1.0.230",
        replaced: ["1.0.229"],
      },
      deps({}, {
        "1.0.229": { publishedAt: OLD, yanked: true },
        "1.0.230": { publishedAt: NEW, yanked: false },
      }),
    ),
    { kind: "yanked-replacement", replaced: ["1.0.229"] },
  );
});

Deno.test("replacing an unyanked crate is a routine bump", async () => {
  assertEquals(
    await findQuarantineExemption(
      {
        ecosystem: "crates.io",
        name: "serde",
        version: "1.0.230",
        replaced: ["1.0.228"],
      },
      deps({}, {
        "1.0.228": { publishedAt: OLD, yanked: false },
        "1.0.230": { publishedAt: NEW, yanked: false },
      }),
    ),
    null,
  );
});

Deno.test("a yanked or unlisted crate release is never exempt, even when an advisory names it", async () => {
  const listings: Record<string, { publishedAt: string; yanked: boolean }>[] = [
    { "1.0.230": { publishedAt: NEW, yanked: true } },
    {},
  ];
  for (const listing of listings) {
    assertEquals(
      await findQuarantineExemption(
        {
          ecosystem: "crates.io",
          name: "serde",
          version: "1.0.230",
          replaced: [],
        },
        deps({ "1.0.230": ["RUSTSEC-2026-0001"] }, listing),
      ),
      null,
    );
  }
});

Deno.test("a crate advisory fix is exempt once the release is confirmed unyanked", async () => {
  assertEquals(
    await findQuarantineExemption(
      { ecosystem: "crates.io", name: "time", version: "0.3.55", replaced: [] },
      deps({ "0.3.55": ["RUSTSEC-2026-0001"] }, {
        "0.3.55": { publishedAt: NEW, yanked: false },
      }),
    ),
    { kind: "advisory-fix", advisories: ["RUSTSEC-2026-0001"] },
  );
});

Deno.test("failed lookups grant no exemption", async () => {
  assertEquals(
    await findQuarantineExemption(
      { ecosystem: "npm", name: "lodash", version: "4.17.21", replaced: [] },
      deps(new Error("OSV down")),
    ),
    null,
  );
  assertEquals(
    await findQuarantineExemption(
      {
        ecosystem: "crates.io",
        name: "serde",
        version: "1.0.230",
        replaced: ["1.0.229"],
      },
      deps({ "1.0.230": ["RUSTSEC-2026-0001"] }, new Error("crates.io down")),
    ),
    null,
  );
});

Deno.test("describeQuarantineExemption names the advisory or the yanked release", () => {
  assertEquals(
    describeQuarantineExemption("npm:lodash@4.17.21", {
      kind: "advisory-fix",
      advisories: ["GHSA-a"],
    }),
    "npm:lodash@4.17.21 is the fix named by GHSA-a, so it skips the release-age quarantine as a security fix",
  );
  assertEquals(
    describeQuarantineExemption("serde@1.0.230", {
      kind: "yanked-replacement",
      replaced: ["1.0.229"],
    }),
    "serde@1.0.230 replaces yanked 1.0.229, so it skips the release-age quarantine as a yanked-release replacement",
  );
});

/** A fake OSV `query` endpoint serving the given pages in order. */
function osvQuery(pages: unknown[], seen: unknown[] = []): typeof fetch {
  let i = 0;
  return ((input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).endsWith("/v1/query")) {
      return Promise.reject(new Error(`unexpected URL ${input}`));
    }
    seen.push(JSON.parse(String(init?.body)));
    const page = pages[i++];
    return page instanceof Response
      ? Promise.resolve(page)
      : Promise.resolve(Response.json(page));
  }) as typeof fetch;
}

const vuln = (id: string, name: string, fixed: string[]) => ({
  id,
  affected: [{
    package: { ecosystem: "crates.io", name },
    ranges: [{
      type: "SEMVER",
      events: [{ introduced: "0" }, ...fixed.map((f) => ({ fixed: f }))],
    }],
  }, {
    // Another package's fix in the same advisory is not this package's.
    package: { ecosystem: "crates.io", name: "other" },
    ranges: [{ type: "SEMVER", events: [{ fixed: "9.9.9" }] }],
  }],
});

Deno.test("fetchAdvisoryFixedVersions maps each fixed version to its advisories across pages", async () => {
  const seen: unknown[] = [];
  const fixes = await fetchAdvisoryFixedVersions("crates.io", "time", {
    fetch: osvQuery([
      {
        vulns: [vuln("RUSTSEC-1", "time", ["0.2.23", "0.3.55"])],
        next_page_token: "p2",
      },
      { vulns: [vuln("RUSTSEC-2", "time", ["0.3.55"])] },
    ], seen),
  });
  assertEquals(
    [...fixes.entries()],
    [["0.2.23", ["RUSTSEC-1"]], ["0.3.55", ["RUSTSEC-1", "RUSTSEC-2"]]],
  );
  assertEquals(seen, [
    { package: { ecosystem: "crates.io", name: "time" } },
    { package: { ecosystem: "crates.io", name: "time" }, page_token: "p2" },
  ]);
});

Deno.test("fetchAdvisoryFixedVersions rejects on an HTTP error, a malformed body or endless pages", async () => {
  await assertRejects(() =>
    fetchAdvisoryFixedVersions("npm", "lodash", {
      fetch: osvQuery([new Response("down", { status: 503 })]),
    })
  );
  await assertRejects(() =>
    fetchAdvisoryFixedVersions("npm", "lodash", {
      fetch: osvQuery([{ vulns: "nope" }]),
    })
  );
  await assertRejects(() =>
    fetchAdvisoryFixedVersions("npm", "lodash", {
      fetch: osvQuery(
        Array.from({ length: 20 }, () => ({ vulns: [], next_page_token: "x" })),
      ),
    })
  );
});
