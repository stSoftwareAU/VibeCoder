/**
 * Tests for crates_sparse_index.ts — the crates.io sparse-index lookup (Issue #5717).
 *
 * The fake `fetch` answers only the one URL a test expects and rejects any
 * other request; no real network is used.
 */
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { crateIndexPath, fetchCrateIndex } from "../lib/crates_sparse_index.ts";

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

Deno.test("crateIndexPath: one-character name", () => {
  assertEquals(crateIndexPath("a"), "1/a");
});

Deno.test("crateIndexPath: two-character name", () => {
  assertEquals(crateIndexPath("ab"), "2/ab");
});

Deno.test("crateIndexPath: three-character name", () => {
  assertEquals(crateIndexPath("abc"), "3/a/abc");
});

Deno.test("crateIndexPath: four-or-more-character name", () => {
  assertEquals(crateIndexPath("serde"), "se/rd/serde");
  assertEquals(crateIndexPath("tokio_util"), "to/ki/tokio_util");
});

Deno.test("crateIndexPath: upper case is lower-cased", () => {
  assertEquals(crateIndexPath("Serde"), "se/rd/serde");
  assertEquals(crateIndexPath("ABC"), "3/a/abc");
});

Deno.test("crateIndexPath: invalid name is refused", () => {
  assertThrows(
    () => crateIndexPath("bad name"),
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
    },
    "1.0.228": { checksum: YANKED_CKSUM, yanked: true },
  });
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
