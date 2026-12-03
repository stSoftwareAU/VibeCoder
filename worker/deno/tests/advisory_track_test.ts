/**
 * Tests for advisory_track.ts — the trusted scheduled tracking service
 * (Issue #5717). A fake OSV and a fake `gh` that records calls and answers by
 * arguments; no network and no real `gh`.
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  type AdvisoryTrackDeps,
  type GhResult,
  runAdvisoryTrack,
} from "../lib/advisory_track.ts";
import { parseTrackingMarker } from "../lib/advisory_lifecycle.ts";

const NOW = new Date("2026-12-03T00:00:00.000Z");
const GHSA = "GHSA-7p2c-4hm3-jw9x";
const REPO = "acme/widgets";
const LOCK = "worker/deno/deno.lock";
const CONFIG = JSON.stringify({ minimumDependencyAge: "P1D" });

const lockText = (npm: string[]): string =>
  JSON.stringify({
    version: "5",
    npm: Object.fromEntries(npm.map((k) => [k, {}])),
  });

function vuln(fixed?: string) {
  return {
    id: GHSA,
    aliases: [],
    database_specific: { severity: "HIGH" },
    affected: [{
      package: { ecosystem: "npm", name: "lodash" },
      ranges: [{
        type: "SEMVER",
        events: [{ introduced: "0" }, ...(fixed ? [{ fixed }] : [])],
      }],
    }],
  };
}

function fakeOsv(
  hits: Record<string, string[]>,
  record: unknown,
  status = 200,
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
      return Promise.resolve(Response.json(record));
    }
    return Promise.reject(new Error(`unexpected URL ${url}`));
  }) as typeof fetch;
}

interface Call {
  args: string[];
  stdin?: string;
}
interface ListedIssue {
  number: number;
  body: string;
  author: { login: string };
}

function harness(opts: {
  issues?: ListedIssue[];
  visibility?: string;
  failOn?: string;
  osvFetch?: typeof fetch;
  files?: Record<string, string>;
  times?: Record<string, string>;
}) {
  const calls: Call[] = [];
  const files = opts.files ?? {
    [LOCK]: lockText(["lodash@4.17.20"]),
    "worker/deno/deno.json": CONFIG,
  };
  const gh = (args: string[], stdin?: string): Promise<GhResult> => {
    calls.push({ args, stdin });
    const joined = args.join(" ");
    if (opts.failOn !== undefined && joined.includes(opts.failOn)) {
      return Promise.resolve({
        code: 1,
        stdout: "",
        stderr: "\nGraphQL: Resource not accessible by integration\nmore",
      });
    }
    if (args[0] === "repo") {
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify({ visibility: opts.visibility ?? "PRIVATE" }),
        stderr: "",
      });
    }
    if (args[0] === "issue" && args[1] === "list") {
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify(opts.issues ?? []),
        stderr: "",
      });
    }
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  const deps: AdvisoryTrackDeps = {
    readTextFile: (p) =>
      p in files
        ? Promise.resolve(files[p]!)
        : Promise.reject(new Error(`ENOENT: no such file ${p}`)),
    osv: {
      fetch: opts.osvFetch ??
        fakeOsv(
          { "lodash@4.17.20": [GHSA] },
          vuln(opts.times ? "4.17.21" : undefined),
        ),
      fetchTimeData: () =>
        opts.times
          ? Promise.resolve(opts.times)
          : Promise.reject(new Error("registry down")),
      now: NOW,
    },
    gh,
    now: NOW,
  };
  const writes = () =>
    calls.filter((c) => c.args[0] === "issue" && c.args[1] !== "list");
  return { calls, deps, writes };
}

const OPTIONS = { repo: REPO, locks: LOCK };
const BOT = { login: "app/github-actions" };
const MARKER =
  `<!-- vibe-advisory-track key="npm:lodash" aliases="${GHSA}" state="deferred" first-seen="2026-11-01T00:00:00.000Z" recheck="2026-12-01T00:00:00.000Z" -->\n- body`;

Deno.test("a new no-patch advisory creates a deferred issue with a recheck date", async () => {
  const h = harness({});
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  const writes = h.writes();
  assertEquals(writes.length, 1);
  assertEquals(writes[0]!.args, [
    "issue",
    "create",
    "--repo",
    REPO,
    "--title",
    `Dependency advisory ${GHSA} in npm:lodash`,
    "--body-file",
    "-",
  ]);
  const body = writes[0]!.stdin!;
  const marker = parseTrackingMarker(body)!;
  assertEquals(marker.state, "deferred");
  assertEquals(marker.recheckAt, "2026-12-10T00:00:00.000Z");
  assertEquals(marker.firstSeen, NOW.toISOString());
  assertStringIncludes(body, `- Inventories: ${LOCK}`);
  assertStringIncludes(r.message, "created issue for npm:lodash");
});

Deno.test("a repeated observation updates the existing issue instead of creating", async () => {
  const h = harness({ issues: [{ number: 7, body: MARKER, author: BOT }] });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  const writes = h.writes();
  assertEquals(writes.length, 1);
  assertEquals(writes[0]!.args, [
    "issue",
    "edit",
    "7",
    "--repo",
    REPO,
    "--body-file",
    "-",
  ]);
  const marker = parseTrackingMarker(writes[0]!.stdin!)!;
  assertEquals(marker.firstSeen, "2026-11-01T00:00:00.000Z");
  assertEquals(marker.state, "deferred");
});

Deno.test("a newly fixable advisory promotes the same issue", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
    times: { "4.17.21": "2026-11-01T00:00:00.000Z" },
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  const writes = h.writes();
  assertEquals(writes.length, 1);
  assertEquals(writes[0]!.args.slice(0, 3), ["issue", "edit", "7"]);
  const marker = parseTrackingMarker(writes[0]!.stdin!)!;
  assertEquals(marker.state, "actionable");
  assertEquals(marker.recheckAt, null);
  assertEquals(marker.firstSeen, "2026-11-01T00:00:00.000Z");
  assertStringIncludes(r.message, "promoted #7");
});

Deno.test("two tracked issues for one advisory keep the lowest and close the other", async () => {
  const h = harness({
    issues: [
      { number: 9, body: MARKER, author: BOT },
      { number: 7, body: MARKER, author: BOT },
    ],
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  const writes = h.writes();
  assertEquals(writes.map((w) => w.args.slice(0, 3)), [
    ["issue", "edit", "7"],
    ["issue", "close", "9"],
  ]);
  assertEquals(writes[1]!.args.slice(3), [
    "--repo",
    REPO,
    "--comment",
    "Duplicate of #7 (Issue #5717 advisory tracking).",
  ]);
});

Deno.test("a tracked issue no longer found is closed as resolved", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
    files: { [LOCK]: lockText([]), "worker/deno/deno.json": CONFIG },
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals(h.writes().map((w) => w.args), [[
    "issue",
    "close",
    "7",
    "--repo",
    REPO,
    "--comment",
    "A fresh, complete default-branch scan no longer finds this advisory (Issue #5717).",
  ]]);
});

Deno.test("a failed scan makes no gh calls and fails", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
    osvFetch: fakeOsv({}, {}, 503),
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, `scan failed for ${LOCK}`);
  assertStringIncludes(r.message, "HTTP 503");
  assertEquals(h.calls, []);
});

Deno.test("an unreadable lock fails with no gh calls", async () => {
  const h = harness({ files: {} });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "ENOENT");
  assertEquals(h.calls, []);
});

Deno.test("a marker from an untrusted author is ignored, so a new issue is created", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: { login: "mallory" } }],
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals(h.writes().map((w) => w.args.slice(0, 2)), [[
    "issue",
    "create",
  ]]);
});

Deno.test("--trusted-author replaces the default trusted logins", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
  });
  await runAdvisoryTrack({ ...OPTIONS, trustedAuthor: "release-bot" }, h.deps);
  assertEquals(h.writes().map((w) => w.args.slice(0, 2)), [[
    "issue",
    "create",
  ]]);
});

Deno.test("a public repository body withholds inventories", async () => {
  const h = harness({ visibility: "PUBLIC" });
  await runAdvisoryTrack(OPTIONS, h.deps);
  const body = h.writes()[0]!.stdin!;
  assertStringIncludes(body, "- Inventories: withheld in a public repository");
  assertEquals(body.includes(LOCK), false);
});

Deno.test("a gh write failure stops the run and quotes stderr", async () => {
  const h = harness({ failOn: "issue create" });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(
    r.message,
    "GraphQL: Resource not accessible by integration",
  );
});

Deno.test("a gh read failure fails before any write", async () => {
  const h = harness({ failOn: "repo view" });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertEquals(h.writes(), []);
});

Deno.test("invalid options fail with a message naming the flag", async () => {
  const h = harness({});
  const noRepo = await runAdvisoryTrack({ locks: LOCK }, h.deps);
  assertStringIncludes(noRepo.message, "--repo");
  const noLocks = await runAdvisoryTrack({ repo: REPO }, h.deps);
  assertStringIncludes(noLocks.message, "--locks");
  const badInterval = await runAdvisoryTrack(
    { ...OPTIONS, reviewIntervalHours: 0 },
    h.deps,
  );
  assertStringIncludes(badInterval.message, "--review-interval-hours");
  assertEquals(h.calls, []);
});
