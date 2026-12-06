/**
 * Tests for crates_sparse_index.ts — the crates.io sparse-index lookup (Issue #5717).
 *
 * The fake `fetch` answers only the one URL a test expects and rejects any
 * other request; no real network is used.
 */
import { assertEquals, assertRejects } from "@std/assert";
import { fetchCrateIndex } from "../lib/crates_sparse_index.ts";

const SERDE_LINE =
  '{"name":"serde","vers":"1.0.229","deps":[],"cksum":"4148590afebada386688f18773da617792bf2ef03ffc1e4cbd2b1d45b023e0ba","features":{},"yanked":false,"rust_version":"1.56","pubtime":"2026-07-18T23:00:00Z"}';
const YANKED_CKSUM = "0123456789abcdef".repeat(4);
const YANKED_LINE =
  `{"name":"serde","vers":"1.0.228","deps":[],"cksum":"${YANKED_CKSUM}","features":{},"yanked":true}`;
const SERDE_URL = "https://index.crates.io/se/rd/serde";

/** A fake fetch that answers `expectedUrl` with `respond()` and rejects everything else. */
function answering(
  expectedUrl: string,
  respond: () => Response,
): typeof fetch {
  return ((input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url !== expectedUrl) {
      return Promise.reject(new Error(`unexpected request: ${url}`));
    }
    return Promise.resolve(respond());
  }) as typeof fetch;
}

/** One index line for version 1.0.0 of any crate, read back from `url`. */
const ONE_VERSION = `{"vers":"1.0.0","cksum":"${YANKED_CKSUM}","yanked":false}`;
const ONE_VERSION_ENTRY = {
  "1.0.0": { checksum: YANKED_CKSUM, yanked: false },
};

/** Fetch `name`, answering only `url`, and check the one version read back. */
async function readFrom(name: string, url: string) {
  return await fetchCrateIndex(
    name,
    answering(url, () => new Response(`${ONE_VERSION}\n`, { status: 200 })),
  );
}

Deno.test("fetchCrateIndex: one-character name is read from 1/<name>", async () => {
  assertEquals(
    await readFrom("a", "https://index.crates.io/1/a"),
    ONE_VERSION_ENTRY,
  );
});

Deno.test("fetchCrateIndex: two-character name is read from 2/<name>", async () => {
  assertEquals(
    await readFrom("ab", "https://index.crates.io/2/ab"),
    ONE_VERSION_ENTRY,
  );
});

Deno.test("fetchCrateIndex: three-character name is read from 3/<first char>/<name>", async () => {
  assertEquals(
    await readFrom("abc", "https://index.crates.io/3/a/abc"),
    ONE_VERSION_ENTRY,
  );
});

Deno.test("fetchCrateIndex: four-or-more-character name is read from <chars 0-1>/<chars 2-3>/<name>", async () => {
  assertEquals(
    await readFrom("serde", SERDE_URL),
    ONE_VERSION_ENTRY,
  );
  assertEquals(
    await readFrom("tokio_util", "https://index.crates.io/to/ki/tokio_util"),
    ONE_VERSION_ENTRY,
  );
});

Deno.test("fetchCrateIndex: upper-case name is lower-cased in the index path", async () => {
  assertEquals(await readFrom("Serde", SERDE_URL), ONE_VERSION_ENTRY);
  assertEquals(
    await readFrom("ABC", "https://index.crates.io/3/a/abc"),
    ONE_VERSION_ENTRY,
  );
});

Deno.test("fetchCrateIndex: invalid name is refused before any request", async () => {
  await assertRejects(
    () =>
      fetchCrateIndex(
        "bad name",
        answering("unused", () => new Response("", { status: 200 })),
      ),
    Error,
    'invalid crate name: "bad name"',
  );
});

Deno.test("fetchCrateIndex: parses two lines, one yanked", async () => {
  const index = await fetchCrateIndex(
    "serde",
    answering(
      SERDE_URL,
      () => new Response(`${SERDE_LINE}\n${YANKED_LINE}\n`, { status: 200 }),
    ),
  );
  assertEquals(index, {
    "1.0.229": {
      checksum:
        "4148590afebada386688f18773da617792bf2ef03ffc1e4cbd2b1d45b023e0ba",
      yanked: false,
      dependencies: [],
      features: {},
    },
    "1.0.228": {
      checksum: YANKED_CKSUM,
      yanked: true,
      dependencies: [],
      features: {},
    },
  });
});

Deno.test("fetchCrateIndex: reads each version's dependency requirements, and leaves a malformed list unknown", async () => {
  const lines = [
    `{"vers":"1.0.0","cksum":"${YANKED_CKSUM}","yanked":false,"deps":[{"name":"smallvec","req":"^1.5","kind":"normal","package":null},{"name":"sv","req":">=1.6.0, <2","kind":"dev","package":"smallvec"}]}`,
    `{"vers":"1.0.1","cksum":"${YANKED_CKSUM}","yanked":false,"deps":[{"name":"smallvec"}]}`,
    `{"vers":"1.0.2","cksum":"${YANKED_CKSUM}","yanked":false}`,
  ];
  const index = await fetchCrateIndex(
    "widget",
    answering(
      "https://index.crates.io/wi/dg/widget",
      () => new Response(`${lines.join("\n")}\n`, { status: 200 }),
    ),
  );
  assertEquals(index["1.0.0"]!.dependencies, [
    {
      name: "smallvec",
      req: "^1.5",
      kind: "normal",
      package: null,
      optional: false,
      features: [],
      defaultFeatures: true,
    },
    {
      name: "sv",
      req: ">=1.6.0, <2",
      kind: "dev",
      package: "smallvec",
      optional: false,
      features: [],
      defaultFeatures: true,
    },
  ]);
  // Not "no dependencies": a missing or malformed list is unknown.
  assertEquals(index["1.0.1"]!.dependencies, undefined);
  assertEquals(index["1.0.2"]!.dependencies, undefined);
});

Deno.test("fetchCrateIndex: reads features, optional and default-feature flags, and leaves a malformed table unknown", async () => {
  const lines = [
    `{"vers":"1.0.0","cksum":"${YANKED_CKSUM}","yanked":false,"deps":[{"name":"smallvec","req":"^1.5","kind":"normal","package":null,"optional":true,"default_features":false,"features":["union"]}],"features":{"default":["std"],"std":[]},"features2":{"serde":["dep:smallvec"]}}`,
    `{"vers":"1.0.1","cksum":"${YANKED_CKSUM}","yanked":false,"deps":[],"features":{"std":"not a list"}}`,
    `{"vers":"1.0.2","cksum":"${YANKED_CKSUM}","yanked":false,"deps":[]}`,
    `{"vers":"1.0.3","cksum":"${YANKED_CKSUM}","yanked":false,"deps":[{"name":"a","req":"1","features":"union"}]}`,
  ];
  const index = await fetchCrateIndex(
    "widget",
    answering(
      "https://index.crates.io/wi/dg/widget",
      () => new Response(`${lines.join("\n")}\n`, { status: 200 }),
    ),
  );
  assertEquals(index["1.0.0"]!.dependencies, [{
    name: "smallvec",
    req: "^1.5",
    kind: "normal",
    package: null,
    optional: true,
    features: ["union"],
    defaultFeatures: false,
  }]);
  assertEquals(index["1.0.0"]!.features, {
    default: ["std"],
    std: [],
    serde: ["dep:smallvec"],
  });
  // Not "no features": a malformed or missing table is unknown.
  assertEquals(index["1.0.1"]!.features, undefined);
  assertEquals(index["1.0.2"]!.features, undefined);
  // A malformed feature list makes the whole dependency list unknown.
  assertEquals(index["1.0.3"]!.dependencies, undefined);
});

Deno.test("fetchCrateIndex: HTTP 404 names the crate as not in the index", async () => {
  await assertRejects(
    () =>
      fetchCrateIndex(
        "serde",
        answering(SERDE_URL, () => new Response("not found", { status: 404 })),
      ),
    Error,
    "crates.io index for serde: HTTP 404 (crate not in the index)",
  );
});

Deno.test("fetchCrateIndex: HTTP 503 throws", async () => {
  await assertRejects(
    () =>
      fetchCrateIndex(
        "serde",
        answering(SERDE_URL, () => new Response("busy", { status: 503 })),
      ),
    Error,
    "crates.io index for serde: HTTP 503",
  );
});

Deno.test("fetchCrateIndex: malformed line names the bad field", async () => {
  const badCksum =
    '{"name":"serde","vers":"1.0.228","deps":[],"cksum":"XYZ","features":{},"yanked":false}';
  await assertRejects(
    () =>
      fetchCrateIndex(
        "serde",
        answering(
          SERDE_URL,
          () => new Response(`${SERDE_LINE}\n${badCksum}\n`, { status: 200 }),
        ),
      ),
    Error,
    "crates.io index for serde: malformed line 2: cksum",
  );
});

Deno.test("fetchCrateIndex: a line without vers is rejected naming vers", async () => {
  const noVers = `{"cksum":"${YANKED_CKSUM}","yanked":false}`;
  await assertRejects(
    () =>
      fetchCrateIndex(
        "serde",
        answering(
          SERDE_URL,
          () => new Response(`${noVers}\n`, { status: 200 }),
        ),
      ),
    Error,
    "crates.io index for serde: malformed line 1: vers",
  );
});

Deno.test("fetchCrateIndex: a line without cksum is rejected naming cksum", async () => {
  const noCksum = '{"vers":"1.0.228","yanked":false}';
  await assertRejects(
    () =>
      fetchCrateIndex(
        "serde",
        answering(
          SERDE_URL,
          () => new Response(`${noCksum}\n`, { status: 200 }),
        ),
      ),
    Error,
    "crates.io index for serde: malformed line 1: cksum",
  );
});

Deno.test("fetchCrateIndex: a line without yanked is rejected naming yanked", async () => {
  const noYanked = `{"vers":"1.0.228","cksum":"${YANKED_CKSUM}"}`;
  await assertRejects(
    () =>
      fetchCrateIndex(
        "serde",
        answering(
          SERDE_URL,
          () => new Response(`${noYanked}\n`, { status: 200 }),
        ),
      ),
    Error,
    "crates.io index for serde: malformed line 1: yanked",
  );
});

Deno.test("fetchCrateIndex: non-JSON line is reported as not valid JSON", async () => {
  await assertRejects(
    () =>
      fetchCrateIndex(
        "serde",
        answering(
          SERDE_URL,
          () => new Response("this is not json\n", { status: 200 }),
        ),
      ),
    Error,
    "crates.io index for serde: malformed line 1: not valid JSON",
  );
});

Deno.test("fetchCrateIndex: a JSON line that is not an object is reported as not a JSON object", async () => {
  await assertRejects(
    () =>
      fetchCrateIndex(
        "serde",
        answering(SERDE_URL, () => new Response("[]\n", { status: 200 })),
      ),
    Error,
    "crates.io index for serde: malformed line 1: not a JSON object",
  );
});

Deno.test("fetchCrateIndex: empty body throws no versions", async () => {
  await assertRejects(
    () =>
      fetchCrateIndex(
        "serde",
        answering(SERDE_URL, () => new Response("", { status: 200 })),
      ),
    Error,
    "crates.io index for serde: no versions",
  );
});
