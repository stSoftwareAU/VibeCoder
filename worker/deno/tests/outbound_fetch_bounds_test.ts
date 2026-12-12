/**
 * Outbound-fetch bounds for every HTTP client the worker owns (Issue #3710).
 *
 * A hung or hostile server used to wedge the worker: no request carried an
 * abort signal, and response bodies were buffered whole before any cap was
 * applied. These tests drive each client with (a) a stalled request and (b) an
 * endless response body, and assert the client aborts rather than waits and
 * cancels the stream rather than buffering it.
 *
 * Issue #986 removed the CI-server clients this suite also covered, along
 * with the vendor they belonged to. What remains are the clients core owns
 * outright (ImgBB, the npm registry and the OSV advisory scan). A private
 * extension's own client is bounded by the extension — `bounded_fetch.ts` is
 * exported for exactly that, and the provider contract in `ci_log_provider.ts`
 * says a provider never throws.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { uploadToImgbb } from "../lib/imgbb_upload.ts";
import { fetchNpmTimeData } from "../lib/npm_package_age.ts";
import {
  fetchAdvisoryFixedVersions,
  type OsvScanDeps,
  scanPackagesWithOsv,
} from "../lib/osv_advisory_scan.ts";

/** A response body that never ends, reporting cancellation. */
function endlessResponse(chunkBytes = 64 * 1024): {
  response: Response;
  cancelled: () => boolean;
  bytesEmitted: () => number;
} {
  let cancelled = false;
  let bytesEmitted = 0;
  const chunk = new TextEncoder().encode("x".repeat(chunkBytes));
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (bytesEmitted > 512 * 1024 * 1024) {
        controller.error(new Error("stream was never cancelled"));
        return;
      }
      bytesEmitted += chunk.byteLength;
      controller.enqueue(chunk.slice());
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, { status: 200 }),
    cancelled: () => cancelled,
    bytesEmitted: () => bytesEmitted,
  };
}

/** A fetch that behaves like a request whose timeout signal fired. */
function timingOutFetch(): (
  url: string | URL | Request,
  init?: RequestInit,
) => Promise<Response> {
  return (_url, init) => {
    assert(init?.signal instanceof AbortSignal, "request must carry a signal");
    return Promise.reject(
      new DOMException("The signal has been aborted", "TimeoutError"),
    );
  };
}

/** Capture the init a client passes to fetch. */
function capturingFetch(response: () => Response): {
  fetchFn: (
    url: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
  init: () => RequestInit | undefined;
} {
  let seen: RequestInit | undefined;
  return {
    fetchFn: (_url, init) => {
      seen = init;
      return Promise.resolve(response());
    },
    init: () => seen,
  };
}

// ── ImgBB ───────────────────────────────────────────────────────────────

Deno.test("uploadToImgbb - upload carries an abort signal", async () => {
  const cap = capturingFetch(() =>
    new Response(
      JSON.stringify({
        success: true,
        data: { display_url: "https://x/y.png" },
      }),
    )
  );
  const result = await uploadToImgbb({
    imageBase64: "Zm9v",
    apiKey: "key",
    fetchFn: cap.fetchFn,
  });
  assert(result.ok);
  assert(
    cap.init()?.signal instanceof AbortSignal,
    "upload must be bounded by a signal",
  );
});

Deno.test("uploadToImgbb - a timed-out upload fails loud", async () => {
  const result = await uploadToImgbb({
    imageBase64: "Zm9v",
    apiKey: "key",
    fetchFn: timingOutFetch(),
    timeoutMs: 30,
  });
  assert(!result.ok);
  assertStringIncludes(result.error.message, "timed out after 30ms");
});

Deno.test("uploadToImgbb - an endless response body is cancelled, not parsed", async () => {
  const endless = endlessResponse();
  const result = await uploadToImgbb({
    imageBase64: "Zm9v",
    apiKey: "key",
    fetchFn: () => Promise.resolve(endless.response),
  });
  assert(!result.ok);
  assertStringIncludes(result.error.message, "exceeded");
  assert(endless.cancelled(), "the ImgBB body stream must be cancelled");
});

// ── npm registry ────────────────────────────────────────────────────────

Deno.test("fetchNpmTimeData - lookup carries an abort signal", async () => {
  const cap = capturingFetch(() =>
    new Response(JSON.stringify({ time: { "1.0.0": "2026-01-01T00:00:00Z" } }))
  );
  const time = await fetchNpmTimeData("playwright", { fetchFn: cap.fetchFn });
  assertEquals(time["1.0.0"], "2026-01-01T00:00:00Z");
  assert(
    cap.init()?.signal instanceof AbortSignal,
    "registry lookup must be bounded by a signal",
  );
});

Deno.test("fetchNpmTimeData - a timed-out lookup rejects with the timeout named", async () => {
  await assertRejects(
    () =>
      fetchNpmTimeData("playwright", {
        fetchFn: timingOutFetch(),
        timeoutMs: 50,
      }),
    Error,
    "timed out after 50ms",
  );
});

Deno.test("fetchNpmTimeData - an endless packument is refused, not buffered", async () => {
  const endless = endlessResponse();
  await assertRejects(
    () =>
      fetchNpmTimeData("playwright", {
        fetchFn: () => Promise.resolve(endless.response),
        maxBytes: 256 * 1024,
      }),
    Error,
    "exceeded",
  );
  assert(endless.cancelled(), "the registry stream must be cancelled");
});

// ── OSV advisory scan ───────────────────────────────────────────────────

function osvDeps(fetchFn: typeof fetch): OsvScanDeps {
  return {
    fetch: fetchFn,
    fetchTimeData: () => Promise.reject(new Error("registry not expected")),
    fetchCrateVersions: () =>
      Promise.reject(new Error("registry not expected")),
    now: new Date("2026-12-03T00:00:00.000Z"),
  };
}

const OSV_OPTIONS = {
  inventory: "worker/deno/deno.lock",
  minimumAgeHoursFor: () => 24,
};
const LODASH = {
  ecosystem: "npm" as const,
  name: "lodash",
  version: "4.17.20",
};

Deno.test("scanPackagesWithOsv - OSV querybatch request carries an abort signal", async () => {
  const cap = capturingFetch(() => Response.json({ results: [{}] }));
  const scan = await scanPackagesWithOsv(
    [LODASH],
    OSV_OPTIONS,
    osvDeps(cap.fetchFn as typeof fetch),
  );
  assertEquals(scan, { kind: "complete", findings: [] });
  assert(
    cap.init()?.signal instanceof AbortSignal,
    "OSV request must be bounded by a signal",
  );
});

Deno.test("scanPackagesWithOsv - an endless querybatch body fails the scan, not buffered", async () => {
  const endless = endlessResponse();
  const scan = await scanPackagesWithOsv(
    [LODASH],
    OSV_OPTIONS,
    osvDeps((() => Promise.resolve(endless.response)) as typeof fetch),
  );
  assert(scan.kind === "failed");
  assert(scan.reason.startsWith("OSV querybatch body"), scan.reason);
  assertStringIncludes(scan.reason, "exceeded the 16777216-byte limit");
  assert(endless.cancelled(), "the OSV body stream must be cancelled");
});

Deno.test("scanPackagesWithOsv - an endless vulnerability record body fails the scan, not buffered", async () => {
  const endless = endlessResponse();
  const fetchFn = ((url: string | URL | Request) => {
    const target = String(url);
    if (target === "https://api.osv.dev/v1/querybatch") {
      return Promise.resolve(Response.json({
        results: [{ vulns: [{ id: "GHSA-7p2c-4hm3-jw9x", modified: "x" }] }],
      }));
    }
    if (target.startsWith("https://api.osv.dev/v1/vulns/")) {
      return Promise.resolve(endless.response);
    }
    return Promise.reject(new Error(`unexpected URL ${target}`));
  }) as typeof fetch;
  const scan = await scanPackagesWithOsv(
    [LODASH],
    OSV_OPTIONS,
    osvDeps(fetchFn),
  );
  assert(scan.kind === "failed");
  assert(
    scan.reason.startsWith("OSV vulnerability GHSA-7p2c-4hm3-jw9x body"),
    scan.reason,
  );
  assertStringIncludes(scan.reason, "exceeded the 16777216-byte limit");
  assert(endless.cancelled(), "the OSV body stream must be cancelled");
});

Deno.test("fetchAdvisoryFixedVersions - an endless query body rejects, not buffered", async () => {
  const endless = endlessResponse();
  const error = await assertRejects(
    () =>
      fetchAdvisoryFixedVersions("npm", "lodash", {
        fetch: () => Promise.resolve(endless.response),
      }),
    Error,
    "OSV query body",
  );
  assertStringIncludes(error.message, "exceeded the 16777216-byte limit");
  assert(endless.cancelled(), "the OSV body stream must be cancelled");
});
