/**
 * Tests for advisory_track.ts — the trusted scheduled tracking service
 * (Issue #5717). A fake OSV and a fake `gh` backed by an in-memory issue store
 * that parses create/edit/close/list and answers from its state; tests assert
 * the resulting store, not the commands issued. No network, no real `gh`.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type AdvisoryTrackDeps,
  type GhResult,
  runAdvisoryTrack,
} from "../lib/advisory_track.ts";
import { parseTrackingMarker } from "../lib/advisory_lifecycle.ts";
import type { WorkerConfig } from "../types.ts";
import { advisoryTrackCommand } from "../commands/advisory_track.ts";
import { parseArgs } from "../mod.ts";
import { parseCargoLockInventory } from "../lib/cargo_lock_inventory.ts";
import {
  buildDependabotFinding,
  renderAlertFindingBody,
} from "../lib/idle_task_templates/alert_feed_template.ts";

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

interface StoredIssue {
  number: number;
  title: string;
  body: string;
  author: { login: string };
  state: "open" | "closed";
  comments: string[];
  createdAt?: string;
  labels: string[];
}
interface ListedIssue {
  number: number;
  body: string;
  author: { login: string };
  createdAt?: string;
  labels?: string[];
}

/** The value following a `--flag` in gh arguments. */
const flagValue = (args: string[], flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
};

function harness(opts: {
  issues?: ListedIssue[];
  visibility?: string;
  failOn?: string;
  osvFetch?: typeof fetch;
  files?: Record<string, string>;
  times?: Record<string, string>;
}) {
  const files = opts.files ?? {
    [LOCK]: lockText(["lodash@4.17.20"]),
    "worker/deno/deno.json": CONFIG,
  };
  /** The fake issue tracker, keyed by issue number. */
  const store = new Map<number, StoredIssue>();
  const remoteFiles = { ...files };
  let revision = "a".repeat(40);
  for (const i of opts.issues ?? []) {
    store.set(i.number, {
      ...i,
      title: `seeded ${i.number}`,
      state: "open",
      comments: [],
      labels: i.labels ?? [],
    });
  }
  const snapshot = () => structuredClone([...store.entries()]);
  const initial = snapshot();
  const fail = (): GhResult => ({
    code: 1,
    stdout: "",
    stderr: "\nGraphQL: Resource not accessible by integration\nmore",
  });
  const ok = (stdout = ""): GhResult => ({ code: 0, stdout, stderr: "" });
  const gh = (args: string[], stdin?: string): Promise<GhResult> => {
    if (opts.failOn !== undefined && args.join(" ").includes(opts.failOn)) {
      return Promise.resolve(fail());
    }
    if (args[0] === "repo") {
      return Promise.resolve(
        ok(
          JSON.stringify({
            visibility: opts.visibility ?? "PRIVATE",
            defaultBranchRef: { name: "main" },
          }),
        ),
      );
    }
    if (args[0] === "label" && args[1] === "create") {
      return Promise.resolve(ok());
    }
    if (args[0] === "api") {
      if (args[1] === `repos/${REPO}/git/ref/heads/main`) {
        return Promise.resolve(
          ok(JSON.stringify({ object: { sha: revision } })),
        );
      }
      const prefix = `repos/${REPO}/contents/`;
      if (args[1]?.startsWith(prefix)) {
        const path = decodeURIComponent(
          args[1].slice(prefix.length).split("?")[0]!,
        );
        const value = remoteFiles[path];
        return Promise.resolve(
          value === undefined
            ? { code: 1, stdout: "", stderr: `ENOENT: no remote file ${path}` }
            : ok(
              JSON.stringify({
                type: "file",
                encoding: "base64",
                content: btoa(value),
              }),
            ),
        );
      }
    }
    if (args[0] !== "issue") {
      return Promise.resolve({ code: 1, stdout: "", stderr: "unsupported" });
    }
    if (args[1] === "list") {
      // Mirrors `gh issue list`: no search support, honours --state and
      // returns at most --limit issues.
      const state = flagValue(args, "--state") ?? "open";
      const limit = Number(flagValue(args, "--limit") ?? "30");
      const open = [...store.values()].filter((i) =>
        state === "all" || i.state === state
      )
        .slice(0, limit)
        .map((issue) => ({
          ...issue,
          labels: issue.labels.map((name) => ({ name })),
        }));
      return Promise.resolve(ok(JSON.stringify(open)));
    }
    if (args[1] === "create") {
      const number = Math.max(0, ...store.keys()) + 1;
      store.set(number, {
        number,
        title: flagValue(args, "--title") ?? "",
        body: stdin ?? "",
        author: BOT,
        state: "open",
        comments: [],
        labels: args.flatMap((arg, i) =>
          arg === "--label" ? [args[i + 1]!] : []
        ),
      });
      return Promise.resolve(ok());
    }
    const issue = store.get(Number(args[2]));
    if (issue === undefined) {
      return Promise.resolve({ code: 1, stdout: "", stderr: "not found" });
    }
    if (args[1] === "edit") {
      if (stdin !== undefined) issue.body = stdin;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--add-label" && !issue.labels.includes(args[i + 1]!)) {
          issue.labels.push(args[i + 1]!);
        }
        if (args[i] === "--remove-label") {
          issue.labels = issue.labels.filter((l) => l !== args[i + 1]);
        }
      }
    } else if (args[1] === "close") {
      issue.state = "closed";
      const comment = flagValue(args, "--comment");
      if (comment !== undefined) issue.comments.push(comment);
    }
    return Promise.resolve(ok());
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
      fetchCrateVersions: () => Promise.reject(new Error("crates.io down")),
      now: NOW,
    },
    gh,
    now: NOW,
    cargoExposure: (path) =>
      Promise.resolve(
        new Map(
          parseCargoLockInventory(files[path]!).packages.map((
            p,
          ) => [`${p.name}@${p.version}`, []]),
        ),
      ),
  };
  return {
    deps,
    store,
    remoteFiles,
    setRevision: (sha: string) => {
      revision = sha;
    },
    /** True when no issue was created, edited or closed. */
    untouched: () => JSON.stringify(snapshot()) === JSON.stringify(initial),
    open: () => [...store.values()].filter((i) => i.state === "open"),
    closed: () => [...store.values()].filter((i) => i.state === "closed"),
  };
}

const OPTIONS = { repo: REPO, locks: LOCK };
const BOT = { login: "app/github-actions" };
const MARKER =
  `<!-- vibe-advisory-track key="npm:lodash" aliases="${GHSA}" state="deferred" first-seen="2026-11-01T00:00:00.000Z" recheck="2026-12-01T00:00:00.000Z" -->\n- body`;

const legacyBody = (packageName = "lodash", ecosystem = "npm") =>
  renderAlertFindingBody(
    buildDependabotFinding(REPO, {
      number: 21,
      ghsaId: GHSA,
      advisoryIds: [GHSA],
      packageName,
      ecosystem,
      severity: "high",
      summary: "An upstream advisory",
      htmlUrl: `https://github.com/${REPO}/security/dependabot/21`,
      firstPatchedVersion: null,
      vulnerableVersionRange: "<4.17.21",
    }),
    "Filed by the fleet",
    "test-boundary",
  );

Deno.test("tracker adopts the real alert-feed body and preserves GitHub first seen", async () => {
  const h = harness({
    issues: [{
      number: 7,
      body: legacyBody(),
      createdAt: "2026-10-01T00:00:00Z",
      author: BOT,
    }],
  });
  const result = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(result.success, true);
  assertEquals([...h.store.keys()], [7]);
  assertEquals(
    parseTrackingMarker(h.store.get(7)!.body)?.firstSeen,
    "2026-10-01T00:00:00Z",
  );
  assertEquals(parseTrackingMarker(h.store.get(7)!.body)?.state, "deferred");
});

Deno.test("legacy adoption distinguishes packages sharing an advisory", async () => {
  const body = legacyBody("other-package");
  const h = harness({
    issues: [{
      number: 7,
      body,
      createdAt: "2026-10-01T00:00:00Z",
      author: BOT,
    }],
  });
  assertEquals((await runAdvisoryTrack(OPTIONS, h.deps)).success, true);
  assertEquals(h.store.size, 2);
  assertEquals(h.store.get(7)!.body, body);
});

Deno.test("legacy adoption refuses missing first-seen evidence without filing", async () => {
  const h = harness({
    issues: [{ number: 7, body: legacyBody(), author: BOT }],
  });
  const result = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(result.success, false);
  assertStringIncludes(result.message, "createdAt");
  assert(h.untouched());
});

Deno.test("tracker adopts a configured fleet author's legacy issue alongside Actions writers", async () => {
  const h = harness({
    issues: [{
      number: 7,
      body: legacyBody(),
      author: { login: "release-bot" },
      createdAt: "2026-10-01T00:00:00Z",
    }],
  });
  const result = await runAdvisoryTrack({
    ...OPTIONS,
    trustedAuthor: "app/github-actions,ReLeAsE-bot",
  }, h.deps);
  assertEquals(result.success, true);
  assertEquals([...h.store.keys()], [7]);
  assertEquals(
    parseTrackingMarker(h.open()[0]!.body)?.firstSeen,
    "2026-10-01T00:00:00Z",
  );
});

Deno.test("a new no-patch advisory creates a deferred issue with a recheck date", async () => {
  const h = harness({});
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals(h.store.size, 1);
  const issue = h.store.get(1)!;
  assertEquals(issue.state, "open");
  assertEquals(issue.title, `Dependency advisory ${GHSA} in npm:lodash`);
  const marker = parseTrackingMarker(issue.body)!;
  assertEquals(marker.state, "deferred");
  assertEquals(marker.recheckAt, "2026-12-10T00:00:00.000Z");
  assertEquals(marker.firstSeen, NOW.toISOString());
  assertStringIncludes(issue.body, `- Inventories: ${LOCK}`);
  assertStringIncludes(issue.body, "- Exposure:");
  assertStringIncludes(
    issue.body,
    `- Assessed default-branch revision: ${"a".repeat(40)}`,
  );
  assertStringIncludes(r.message, "created issue for npm:lodash");
});

Deno.test("tracker verifies a JSONC-only Deno configuration on the default branch", async () => {
  const h = harness({
    files: {
      [LOCK]: lockText(["lodash@4.17.20"]),
      "worker/deno/deno.jsonc":
        '// repository policy\n{"minimumDependencyAge":"P2D",}',
    },
  });
  const read = h.deps.readTextFile;
  h.deps.readTextFile = (path) =>
    path === "worker/deno/deno.json"
      ? Promise.reject(new Deno.errors.NotFound(path))
      : read(path);
  const result = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(result.success, true);
  assertEquals(parseTrackingMarker(h.open()[0]!.body)?.state, "deferred");
});

Deno.test("a repeated observation updates the existing issue instead of creating", async () => {
  const h = harness({ issues: [{ number: 7, body: MARKER, author: BOT }] });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals([...h.store.keys()], [7]);
  const issue = h.store.get(7)!;
  assertEquals(issue.state, "open");
  assert(issue.body !== MARKER);
  const marker = parseTrackingMarker(issue.body)!;
  assertEquals(marker.firstSeen, "2026-11-01T00:00:00.000Z");
  assertEquals(marker.state, "deferred");
  assertEquals(marker.recheckAt, "2026-12-10T00:00:00.000Z");
});

Deno.test("concurrent advisory writers converge on the same open tracking issue", async () => {
  const h = harness({});
  let listings = 0;
  let release!: () => void;
  const bothListed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gh = h.deps.gh;
  h.deps.gh = async (args, stdin) => {
    const result = await gh(args, stdin);
    if (args[0] === "issue" && args[1] === "list" && listings < 2) {
      listings++;
      if (listings === 2) release();
      await bothListed;
    }
    return result;
  };
  const results = await Promise.all([
    runAdvisoryTrack(OPTIONS, h.deps),
    runAdvisoryTrack(OPTIONS, h.deps),
  ]);
  assertEquals(results.map((r) => r.success), [true, true]);
  assertEquals(h.open().map((i) => i.number), [1]);
  assertEquals(parseTrackingMarker(h.open()[0]!.body)?.state, "deferred");
  assertEquals(h.closed().map((i) => i.number), [2]);
  assertStringIncludes(h.closed()[0]!.comments[0]!, "Duplicate of #1");
});

Deno.test("a newly fixable advisory promotes the same issue", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
    times: { "4.17.21": "2026-11-01T00:00:00.000Z" },
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals([...h.store.keys()], [7]);
  const issue = h.store.get(7)!;
  assertEquals(issue.state, "open");
  const marker = parseTrackingMarker(issue.body)!;
  assertEquals(marker.state, "actionable");
  assertEquals(marker.recheckAt, null);
  assertEquals(marker.firstSeen, "2026-11-01T00:00:00.000Z");
  assertStringIncludes(r.message, "promoted #7");
});

Deno.test("repair promotion and withdrawal manage only labels the tracker added", async () => {
  const h = harness({ times: { "4.17.21": "2026-11-01T00:00:00Z" } });
  assertEquals((await runAdvisoryTrack(OPTIONS, h.deps)).success, true);
  assertEquals(h.open()[0]!.labels.sort(), [
    "idle-task",
    "security",
    "severity:high",
  ]);
  assertEquals(parseTrackingMarker(h.open()[0]!.body)?.ownedLabels?.sort(), [
    "idle-task",
    "security",
    "severity:high",
  ]);
  h.deps.osv.fetch = fakeOsv({ "lodash@4.17.20": [GHSA] }, vuln());
  assertEquals((await runAdvisoryTrack(OPTIONS, h.deps)).success, true);
  assertEquals(h.open()[0]!.labels.sort(), ["security", "severity:high"]);
  assertEquals(parseTrackingMarker(h.open()[0]!.body)?.state, "deferred");
  const shared = harness({
    issues: [{
      number: 7,
      body: MARKER,
      author: BOT,
      labels: ["idle-task", "severity:low"],
    }],
  });
  assertEquals((await runAdvisoryTrack(OPTIONS, shared.deps)).success, true);
  assertEquals(shared.open()[0]!.labels.sort(), [
    "idle-task",
    "security",
    "severity:high",
    "severity:low",
  ]);
  assertEquals(
    parseTrackingMarker(shared.open()[0]!.body)?.ownedLabels?.sort(),
    ["security", "severity:high"],
  );
});

Deno.test("a critical no-fix advisory signals mitigation without scheduling a futile repair", async () => {
  const h = harness({
    osvFetch: fakeOsv({ "lodash@4.17.20": [GHSA] }, {
      ...vuln(),
      database_specific: { severity: "CRITICAL" },
    }),
  });
  assertEquals((await runAdvisoryTrack(OPTIONS, h.deps)).success, true);
  assertEquals(h.open()[0]!.labels.sort(), [
    "escalated",
    "security",
    "severity:critical",
  ]);
  assertStringIncludes(
    h.open()[0]!.body,
    "owner review for mitigation is required even without a suitable fix",
  );
  h.deps.osv.fetch = fakeOsv({ "lodash@4.17.20": [GHSA] }, vuln());
  assertEquals((await runAdvisoryTrack(OPTIONS, h.deps)).success, true);
  assertEquals(h.open()[0]!.labels.sort(), ["security", "severity:high"]);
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
  assertEquals(h.open().map((i) => i.number), [7]);
  assertEquals(h.closed().map((i) => i.number), [9]);
  assertEquals(h.store.get(9)!.comments, [
    "Duplicate of #7 (Issue #5717 advisory tracking).",
  ]);
  assertEquals(h.store.get(7)!.comments, []);
  assert(h.store.get(7)!.body !== MARKER);
});

Deno.test("a tracked issue no longer found is closed as resolved", async () => {
  const observed = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
  });
  assertEquals((await runAdvisoryTrack(OPTIONS, observed.deps)).success, true);
  const scopedBody = observed.store.get(7)!.body;
  const h = harness({
    issues: [{ number: 7, body: scopedBody, author: BOT }],
    files: { [LOCK]: lockText([]), "worker/deno/deno.json": CONFIG },
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals(h.open(), []);
  assertEquals(h.store.get(7)!.state, "closed");
  assertEquals(h.store.get(7)!.body, scopedBody);
  assertEquals(h.store.get(7)!.comments, [
    `A fresh, complete default-branch scan of ${
      "a".repeat(40)
    } no longer finds this advisory (Issue #5717).`,
  ]);
});

Deno.test("a failed scan changes no issues and fails", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
    osvFetch: fakeOsv({}, {}, 503),
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, `scan failed for ${LOCK}`);
  assertStringIncludes(r.message, "HTTP 503");
  assert(h.untouched());
});

Deno.test("an unreadable lock fails and changes no issues", async () => {
  const h = harness({
    files: {},
    issues: [{ number: 7, body: MARKER, author: BOT }],
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "ENOENT");
  assert(h.untouched());
});

Deno.test("a fix whose publication date cannot be fetched is tracked as unknown", async () => {
  const h = harness({});
  // A fix exists but the registry (fake: "registry down") cannot date it.
  h.deps.osv.fetch = fakeOsv({ "lodash@4.17.20": [GHSA] }, vuln("4.17.21"));
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "registry down");
  const issue = h.store.get(1)!;
  assertEquals(parseTrackingMarker(issue.body)!.state, "unknown");
});

Deno.test("a marker from an untrusted author is ignored, so a new issue is created", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: { login: "mallory" } }],
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals(h.store.get(7)!.body, MARKER);
  assertEquals(h.store.get(7)!.state, "open");
  assertEquals(h.store.size, 2);
  assertEquals(parseTrackingMarker(h.store.get(8)!.body)!.state, "deferred");
});

Deno.test("--trusted-author replaces the default trusted logins", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
  });
  await runAdvisoryTrack({ ...OPTIONS, trustedAuthor: "release-bot" }, h.deps);
  assertEquals(h.store.get(7)!.body, MARKER);
  assertEquals(h.store.size, 2);
});

Deno.test("a public repository body withholds inventories", async () => {
  const h = harness({ visibility: "PUBLIC" });
  await runAdvisoryTrack(OPTIONS, h.deps);
  const body = h.store.get(1)!.body;
  assertStringIncludes(body, "- Inventories: withheld in a public repository");
  assertStringIncludes(body, "- Exposure: withheld in a public repository");
  assertEquals(body.includes(LOCK), false);
});

Deno.test("a gh write failure stops the run, quotes stderr and creates nothing", async () => {
  const h = harness({ failOn: "issue create" });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(
    r.message,
    "GraphQL: Resource not accessible by integration",
  );
  assertEquals(h.store.size, 0);
});

Deno.test("a gh read failure fails before any write", async () => {
  const h = harness({
    failOn: "repo view",
    issues: [{ number: 7, body: MARKER, author: BOT }],
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assert(h.untouched());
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
  assert(h.untouched());
});

Deno.test("an issue listing that fills the limit fails naming it and writes nothing", async () => {
  const filler: ListedIssue[] = Array.from({ length: 1000 }, (_, i) => ({
    number: i + 1,
    body: "unrelated",
    author: BOT,
  }));
  const h = harness({ issues: filler });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "limit of 1000");
  assert(h.untouched());
});

Deno.test("a listing below the limit ignores non-tracker issues", async () => {
  const h = harness({
    issues: [
      { number: 3, body: "just a bug report", author: BOT },
      { number: 4, body: null as unknown as string, author: BOT },
      { number: 7, body: MARKER, author: BOT },
    ],
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals(h.store.get(3)!.body, "just a bug report");
  assertEquals(h.store.size, 3);
  assert(h.store.get(7)!.body !== MARKER);
});

Deno.test("issue bodies have secrets redacted, keep the marker and the rest of the text", async () => {
  const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
  const lock = `worker/${token}/deno.lock`;
  const h = harness({
    files: {
      [lock]: lockText(["lodash@4.17.20"]),
      [`worker/${token}/deno.json`]: CONFIG,
    },
  });
  const r = await runAdvisoryTrack({ ...OPTIONS, locks: lock }, h.deps);
  assertEquals(r.success, true);
  const body = h.store.get(1)!.body;
  assertEquals(body.includes(token), false);
  assertStringIncludes(body, "***REDACTED***");
  assertStringIncludes(body, "- Severity:");
  assertEquals(parseTrackingMarker(body)!.state, "deferred");
  assertEquals(parseTrackingMarker(body)!.dependencyKey, "npm:lodash");
});

Deno.test("JSR packages are reported as not covered by any feed, never as clean", async () => {
  const h = harness({
    files: {
      [LOCK]: JSON.stringify({
        version: "5",
        npm: { "lodash@4.17.20": {} },
        jsr: { "@std/assert@1.0.13": {}, "@std/path@1.1.0": {} },
      }),
      "worker/deno/deno.json": CONFIG,
    },
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertStringIncludes(
    r.message,
    "2 packages are not covered by any advisory feed and were not scanned (JSR, or git and non-crates.io registry crates)",
  );
});

Deno.test("a lock with no JSR section adds no JSR line", async () => {
  const h = harness({});
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals(r.message.includes("JSR"), false);
});

const CARGO_LOCK = "service/Cargo.lock";
const CRATE_GHSA = "GHSA-9c3f-xh7v-2m4q";
const cargoLockText = `# This file is automatically @generated by Cargo.
# It is not intended for manual editing.
version = 4

[[package]]
name = "app"
version = "0.1.0"
dependencies = [
 "smallvec",
]

[[package]]
name = "smallvec"
version = "1.6.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
`;
const crateVuln = {
  id: CRATE_GHSA,
  aliases: [],
  database_specific: { severity: "HIGH" },
  affected: [{
    package: { ecosystem: "crates.io", name: "smallvec" },
    ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }],
  }],
};
const crateOsv = ((input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/querybatch")) {
    const body = JSON.parse(String(init?.body)) as {
      queries: { package: { name: string }; version: string }[];
    };
    return Promise.resolve(Response.json({
      results: body.queries.map((q) =>
        q.package.name === "smallvec" && q.version === "1.6.0"
          ? { vulns: [{ id: CRATE_GHSA }] }
          : {}
      ),
    }));
  }
  if (url.endsWith(`/vulns/${CRATE_GHSA}`)) {
    return Promise.resolve(Response.json(crateVuln));
  }
  return Promise.reject(new Error(`unexpected URL ${url}`));
}) as typeof fetch;

Deno.test("a Cargo.lock with --cargo-minimum-age-hours files an issue keyed crates.io:<crate>", async () => {
  const h = harness({
    files: { [CARGO_LOCK]: cargoLockText },
    osvFetch: crateOsv,
  });
  const r = await runAdvisoryTrack(
    { repo: REPO, locks: CARGO_LOCK, cargoMinimumAgeHours: 24 },
    h.deps,
  );
  assertEquals(r.success, true);
  assertEquals(h.store.size, 1);
  const issue = h.store.get(1)!;
  assertEquals(
    issue.title,
    `Dependency advisory ${CRATE_GHSA} in crates.io:smallvec`,
  );
  assertEquals(
    parseTrackingMarker(issue.body)!.dependencyKey,
    "crates.io:smallvec",
  );
});

Deno.test("a Cargo.lock without --cargo-minimum-age-hours fails before any gh write", async () => {
  const h = harness({
    files: { [CARGO_LOCK]: cargoLockText },
    osvFetch: crateOsv,
  });
  const r = await runAdvisoryTrack({ repo: REPO, locks: CARGO_LOCK }, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "--cargo-minimum-age-hours");
  assert(h.untouched());
});

Deno.test("an unsupported lock basename fails and changes no issues", async () => {
  const h = harness({});
  const r = await runAdvisoryTrack(
    { repo: REPO, locks: "web/package-lock.json" },
    h.deps,
  );
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "unsupported lockfile web/package-lock.json");
  assert(h.untouched());
});

Deno.test("a negative cargoMinimumAgeHours with a Cargo.lock is refused naming the flag", async () => {
  const h = harness({
    files: { [CARGO_LOCK]: cargoLockText },
    osvFetch: crateOsv,
  });
  const r = await runAdvisoryTrack(
    { repo: REPO, locks: CARGO_LOCK, cargoMinimumAgeHours: -1 },
    h.deps,
  );
  assertEquals(r.success, false);
  assertStringIncludes(
    r.message,
    "--cargo-minimum-age-hours (a non-negative number) is required",
  );
  assert(h.untouched());
});

Deno.test("the command rejects a negative or non-numeric --cargo-minimum-age-hours", async () => {
  for (const bad of ["-1", "abc"]) {
    // The command returns on this validation before it reads the config.
    const r = await advisoryTrackCommand.execute({
      repo: REPO,
      locks: CARGO_LOCK,
      "cargo-minimum-age-hours": bad,
    }, {} as unknown as WorkerConfig);
    assertEquals(r.success, false);
    assertEquals(
      r.message,
      "advisory-track: --cargo-minimum-age-hours must be a non-negative number",
    );
  }
});

Deno.test("through parseArgs, the command accepts --cargo-minimum-age-hours 24 and 0 and refuses -1", async () => {
  // The lock path does not exist, so an accepted flag reaches the scan and
  // fails reading the lock, before any gh call.
  const dir = await Deno.makeTempDir();
  const lock = `${dir}/missing/Cargo.lock`;
  try {
    const run = (extra: string[]) => {
      const { args } = parseArgs([
        "advisory-track",
        "--repo",
        REPO,
        "--locks",
        lock,
        ...extra,
      ]);
      return advisoryTrackCommand.execute(args, {} as unknown as WorkerConfig);
    };
    for (const hours of ["24", "0"]) {
      const r = await run(["--cargo-minimum-age-hours", hours]);
      assertEquals(r.success, false);
      assertStringIncludes(r.message, `scan failed for ${lock}`);
    }
    // -1, and the flag with no value (which parseArgs delivers as true).
    for (const bad of [["-1"], []]) {
      const r = await run(["--cargo-minimum-age-hours", ...bad]);
      assertEquals(
        r.message,
        "advisory-track: --cargo-minimum-age-hours must be a non-negative number",
      );
    }
    // --review-interval-hours arrives as a number too: 0 and no value are
    // refused, rather than falling back to the default; 72 is accepted.
    const noInterval = await run([
      "--cargo-minimum-age-hours",
      "24",
      "--review-interval-hours",
    ]);
    assertEquals(
      noInterval.message,
      "advisory-track: --review-interval-hours must be a number greater than 0",
    );
    const zero = await run([
      "--cargo-minimum-age-hours",
      "24",
      "--review-interval-hours",
      "0",
    ]);
    assertEquals(
      zero.message,
      "advisory-track: --review-interval-hours must be a number greater than 0",
    );
    const weekly = await run([
      "--cargo-minimum-age-hours",
      "24",
      "--review-interval-hours",
      "72",
    ]);
    assertStringIncludes(weekly.message, `scan failed for ${lock}`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Cargo tracking defers a young fix until its configured eligibility time", async () => {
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
  const h = harness({
    files: { [CARGO_LOCK]: cargoLockText },
    osvFetch: ((input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith(`/vulns/${CRATE_GHSA}`)
        ? Promise.resolve(Response.json(fixed))
        : crateOsv(input, init)) as typeof fetch,
  });
  h.deps.osv.fetchCrateVersions = () =>
    Promise.resolve({
      "1.6.1": { publishedAt: "2026-12-02T12:00:00.000Z", yanked: false },
    });
  const deferred = await runAdvisoryTrack(
    { repo: REPO, locks: CARGO_LOCK, cargoMinimumAgeHours: 24 },
    h.deps,
  );
  assertEquals(deferred.success, true);
  const marker = parseTrackingMarker(h.store.get(1)!.body)!;
  assertEquals(marker.state, "deferred");
  assertEquals(marker.recheckAt, "2026-12-03T12:00:00.000Z");
  const eligible = await runAdvisoryTrack(
    { repo: REPO, locks: CARGO_LOCK, cargoMinimumAgeHours: 0 },
    h.deps,
  );
  assertEquals(eligible.success, true);
  assertEquals(h.store.size, 1);
  const promoted = parseTrackingMarker(h.store.get(1)!.body)!;
  assertEquals(promoted.state, "actionable");
  assertEquals(promoted.recheckAt, null);
});

Deno.test("a feed update preserves historical advisory aliases", async () => {
  const previous = MARKER.replace(
    `aliases="${GHSA}"`,
    `aliases="CVE-2026-1234,${GHSA}"`,
  );
  const h = harness({ issues: [{ number: 7, body: previous, author: BOT }] });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals(parseTrackingMarker(h.store.get(7)!.body)?.aliases, [
    "CVE-2026-1234",
    GHSA,
  ]);
  assertEquals(h.open().map((i) => i.number), [7]);
});

Deno.test("an unknown repository visibility stops before exposing inventories", async () => {
  const h = harness({ visibility: "UNKNOWN" });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "visibility");
  assertEquals(h.untouched(), true);
  const allowed = harness({ visibility: "PUBLIC" });
  assertEquals((await runAdvisoryTrack(OPTIONS, allowed.deps)).success, true);
  assertStringIncludes(
    allowed.open()[0]!.body,
    "Inventories: withheld in a public repository",
  );
});

Deno.test("a missing issue body is an incomplete listing, not an empty tracker set", async () => {
  const h = harness({ issues: [{ number: 7, body: MARKER, author: BOT }] });
  const original = h.deps.gh;
  h.deps.gh = (args, stdin) =>
    args[0] === "issue" && args[1] === "list"
      ? Promise.resolve({
        code: 0,
        stdout: JSON.stringify([{ number: 7, author: BOT }]),
        stderr: "",
      })
      : original(args, stdin);
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "body");
  assertEquals(h.untouched(), true);
  const allowed = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
  });
  assertEquals((await runAdvisoryTrack(OPTIONS, allowed.deps)).success, true);
  assertEquals(allowed.open().map((i) => i.number), [7]);
});

Deno.test("tracking refuses a local graph that differs from the current default branch", async () => {
  const h = harness({});
  h.remoteFiles[LOCK] = lockText([]);
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "does not match the default-branch snapshot");
  assertEquals(h.untouched(), true);
});

Deno.test("a default branch advancing during the scan leaves issues unchanged", async () => {
  const h = harness({ issues: [{ number: 7, body: MARKER, author: BOT }] });
  const fetch = h.deps.osv.fetch;
  h.deps.osv.fetch = (input, init) => {
    h.setRevision("b".repeat(40));
    return fetch(input, init);
  };
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "default branch advanced");
  assertEquals(h.untouched(), true);
});

Deno.test("an old marker without inventory coverage is kept open after an empty scan", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
    osvFetch: fakeOsv({}, {}),
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals(h.open().map((i) => i.number), [7]);
  assertStringIncludes(r.message, "coverage");
});

Deno.test("a narrower inventory scan neither overwrites nor resolves a broader tracker", async () => {
  const otherLock = "container/deno-seed/deno.lock";
  const full = harness({
    files: {
      [LOCK]: lockText(["lodash@4.17.20"]),
      "worker/deno/deno.json": CONFIG,
      [otherLock]: lockText(["lodash@4.17.20"]),
      "container/deno-seed/deno.json": CONFIG,
    },
  });
  assertEquals(
    (await runAdvisoryTrack(
      { ...OPTIONS, locks: `${LOCK},${otherLock}` },
      full.deps,
    )).success,
    true,
  );
  const body = full.open()[0]!.body;
  assertEquals(parseTrackingMarker(body)?.coverage?.length, 2);
  for (const affected of [true, false]) {
    const narrow = harness({
      issues: [{ number: 1, body, author: BOT }],
      ...(affected ? {} : { osvFetch: fakeOsv({}, {}) }),
    });
    const r = await runAdvisoryTrack(OPTIONS, narrow.deps);
    assertEquals(r.success, true);
    assertEquals(narrow.open().map((i) => i.number), [1]);
    assertEquals(narrow.store.get(1)!.body, body);
    assertStringIncludes(r.message, "coverage");
  }
});

Deno.test("deduplication keeps the earliest first-seen date across trusted issues", async () => {
  const h = harness({
    issues: [
      { number: 7, body: MARKER, author: BOT },
      {
        number: 9,
        body: MARKER.replace(
          "2026-11-01T00:00:00.000Z",
          "2026-10-01T00:00:00.000Z",
        ),
        author: BOT,
      },
    ],
  });
  assertEquals((await runAdvisoryTrack(OPTIONS, h.deps)).success, true);
  assertEquals(h.open().map((i) => i.number), [7]);
  assertEquals(
    parseTrackingMarker(h.store.get(7)!.body)?.firstSeen,
    "2026-10-01T00:00:00.000Z",
  );
});

for (
  const [endpoint, replacement, message] of [
    ["git/ref/heads/main", { object: {} }, "object.sha"],
    ["contents/", { type: "file", encoding: "base64" }, "base64 content"],
  ] as const
) {
  Deno.test(`incomplete ${endpoint} evidence prevents tracking writes`, async () => {
    const h = harness({ issues: [{ number: 7, body: MARKER, author: BOT }] });
    const original = h.deps.gh;
    h.deps.gh = (args, stdin) =>
      args[0] === "api" && args[1]?.includes(endpoint)
        ? Promise.resolve({
          code: 0,
          stdout: JSON.stringify(replacement),
          stderr: "",
        })
        : original(args, stdin);
    const r = await runAdvisoryTrack(OPTIONS, h.deps);
    assertEquals(r.success, false);
    assertStringIncludes(r.message, message);
    assertEquals(h.untouched(), true);
  });
}

Deno.test("a later eligible registry patch promotes the existing issue despite an immature first fix", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
    times: {
      "4.17.21": "2026-12-02T12:00:00Z",
      "4.17.22": "2026-11-01T00:00:00Z",
    },
  });
  const result = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(result.success, true);
  assertEquals(h.open().map((i) => i.number), [7]);
  assertEquals(parseTrackingMarker(h.store.get(7)!.body)?.state, "actionable");
  assertStringIncludes(
    h.store.get(7)!.body,
    "Verified fixed version: 4.17.22 via age-eligible",
  );
});

Deno.test("an unreadable trusted tracking marker fails instead of filing a duplicate", async () => {
  const h = harness({
    issues: [{
      number: 7,
      body: MARKER.replace('state="deferred"', 'state="unreadable"'),
      author: BOT,
    }],
  });
  const result = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(result.success, false);
  assertStringIncludes(
    result.message,
    "unreadable advisory tracking marker in #7",
  );
  assertEquals(h.untouched(), true);
});

Deno.test("tracker failures redact credentials and keep their cause under a worker marker", async () => {
  const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
  const h = harness({});
  const read = h.deps.readTextFile;
  h.deps.readTextFile = () =>
    Promise.reject(new Error(`rate limit at registry with token ${token}`));
  const failed = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(failed.success, false);
  assertEquals(failed.message.startsWith("Advisory tracking failed:"), true);
  assertStringIncludes(failed.message, "rate limit at registry");
  assertEquals(failed.message.includes(token), false);
  assert(h.untouched());
  h.deps.readTextFile = read;
  assertEquals((await runAdvisoryTrack(OPTIONS, h.deps)).success, true);
});
