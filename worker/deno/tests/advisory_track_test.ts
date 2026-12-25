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
import type { DirEntry } from "../lib/advisory_inventories.ts";
import { parseTrackingMarker } from "../lib/advisory_lifecycle.ts";
import type { WorkerConfig } from "../types.ts";
import { advisoryTrackCommand } from "../commands/advisory_track.ts";
import { parseArgs } from "../mod.ts";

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
}
interface ListedIssue {
  number: number;
  body: string;
  author: { login: string };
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
  config?: string;
  /** CVE ids the exploited catalogue lists; null makes it unreadable. */
  exploited?: string[] | null;
  /** Directory entries for --locks-root, by path. */
  dirs?: Record<string, DirEntry[]>;
}) {
  const files = opts.files ?? {
    [LOCK]: lockText(["lodash@4.17.20"]),
    "worker/deno/deno.json": opts.config ?? CONFIG,
  };
  /** The fake issue tracker, keyed by issue number. */
  const store = new Map<number, StoredIssue>();
  for (const i of opts.issues ?? []) {
    store.set(i.number, {
      ...i,
      title: `seeded ${i.number}`,
      state: "open",
      comments: [],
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
        ok(JSON.stringify({ visibility: opts.visibility ?? "PRIVATE" })),
      );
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
        .map(({ number, body, author }) => ({ number, body, author }));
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
      });
      return Promise.resolve(ok());
    }
    const issue = store.get(Number(args[2]));
    if (issue === undefined) {
      return Promise.resolve({ code: 1, stdout: "", stderr: "not found" });
    }
    if (args[1] === "edit") issue.body = stdin ?? "";
    else if (args[1] === "comment") {
      issue.comments.push(flagValue(args, "--body") ?? "");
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
    readDir: (path) =>
      opts.dirs?.[path]
        ? Promise.resolve(opts.dirs[path])
        : Promise.reject(new Error(`ENOENT: no such directory ${path}`)),
    knownExploitedCves: () =>
      opts.exploited === null
        ? Promise.reject(new Error("HTTP 503"))
        : Promise.resolve(new Set(opts.exploited ?? [])),
    now: NOW,
  };
  return {
    deps,
    store,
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
  assertStringIncludes(r.message, "created issue for npm:lodash");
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

Deno.test("a too-young fix is tracked as actionable at once, with or without an exclude in deno.json", async () => {
  const fixedAt = { "4.17.21": "2026-12-02T12:00:00.000Z" };
  // The quarantine guards routine bumps, not a CVE fix: no override needed.
  const plain = harness({ times: fixedAt });
  const r1 = await runAdvisoryTrack(OPTIONS, plain.deps);
  assertEquals(r1.success, true);
  const plainMarker = parseTrackingMarker(plain.store.get(1)!.body)!;
  assertEquals(plainMarker.state, "actionable");
  assertEquals(plainMarker.recheckAt, null);

  const overridden = harness({
    times: fixedAt,
    config: JSON.stringify({
      minimumDependencyAge: { age: "P1D", exclude: ["npm:lodash"] },
    }),
  });
  const r2 = await runAdvisoryTrack(OPTIONS, overridden.deps);
  assertEquals(r2.success, true);
  assertEquals(overridden.store.size, 1);
  const actionable = parseTrackingMarker(overridden.store.get(1)!.body)!;
  assertEquals(actionable.state, "actionable");
  assertEquals(actionable.recheckAt, null);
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
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
    files: { [LOCK]: lockText([]), "worker/deno/deno.json": CONFIG },
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, true);
  assertEquals(h.open(), []);
  assertEquals(h.store.get(7)!.state, "closed");
  assertEquals(h.store.get(7)!.body, MARKER);
  assertEquals(h.store.get(7)!.comments, [
    "A fresh, complete default-branch scan no longer finds this advisory (Issue #5717).",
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
  assertEquals(r.success, true);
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

Deno.test("a run leaves tracking issues of an ecosystem it did not scan open, and closes a resolved one it did (Issue #6183)", async () => {
  const crate = MARKER.replace("npm:lodash", "crates.io:time")
    .replace(GHSA, CRATE_GHSA);
  const npm = MARKER.replace("npm:lodash", "npm:left-pad")
    .replace(GHSA, "GHSA-2222-3333-4444");
  const issues = [
    { number: 7, body: crate, author: BOT },
    { number: 8, body: npm, author: BOT },
  ];

  const deno = harness({ issues });
  const r1 = await runAdvisoryTrack(OPTIONS, deno.deps);
  assertEquals(r1.success, true, r1.message);
  assertEquals(deno.store.get(7)!.state, "open");
  assertEquals(deno.store.get(7)!.body, crate);
  assertEquals(deno.store.get(7)!.comments, []);
  assertEquals(deno.store.get(8)!.state, "closed");

  const cargo = harness({
    issues,
    files: { "Cargo.lock": "version = 4\n" },
  });
  const r2 = await runAdvisoryTrack(
    { repo: REPO, locks: "Cargo.lock", cargoMinimumAgeHours: 24 },
    cargo.deps,
  );
  assertEquals(r2.success, true, r2.message);
  assertEquals(cargo.store.get(7)!.state, "closed");
  assertEquals(cargo.store.get(8)!.state, "open");
  assertEquals(cargo.store.get(8)!.body, npm);
  assertEquals(cargo.store.get(8)!.comments, []);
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

Deno.test("Cargo tracking makes a young fix actionable at once, whatever the configured age", async () => {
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
  const young = await runAdvisoryTrack(
    { repo: REPO, locks: CARGO_LOCK, cargoMinimumAgeHours: 24 },
    h.deps,
  );
  assertEquals(young.success, true);
  const marker = parseTrackingMarker(h.store.get(1)!.body)!;
  assertEquals(marker.state, "actionable");
  assertEquals(marker.recheckAt, null);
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

// --- Issue #5939 -----------------------------------------------------------

const CVE = "CVE-2026-12345";
const file = (name: string): DirEntry => ({
  name,
  isFile: true,
  isDirectory: false,
});
const dir = (name: string): DirEntry => ({
  name,
  isFile: false,
  isDirectory: true,
});
/** The lodash advisory with a CVE id, so the exploited catalogue applies. */
const withCve = (fixed?: string) =>
  fakeOsv({ "lodash@4.17.20": [GHSA] }, { ...vuln(fixed), aliases: [CVE] });

Deno.test("an advisory newly listed as exploited escalates its own issue once, with no fix to adopt (Issue #5939)", async () => {
  const opts = {
    issues: [{ number: 7, body: MARKER, author: BOT }],
    osvFetch: withCve(),
  };
  const h = harness({ ...opts, exploited: [CVE] });
  assertEquals((await runAdvisoryTrack(OPTIONS, h.deps)).success, true);
  assertEquals((await runAdvisoryTrack(OPTIONS, h.deps)).success, true);
  assertEquals([...h.store.keys()], [7]);
  const issue = h.store.get(7)!;
  assertStringIncludes(issue.body, "- Active exploitation: yes");
  assertStringIncludes(issue.body, "- Escalation: owner review");
  assertEquals(parseTrackingMarker(issue.body)!.state, "deferred");
  assertEquals(issue.comments.length, 1);
  assertStringIncludes(issue.comments[0]!, "actively exploited");

  const quiet = harness({ ...opts, exploited: ["CVE-2020-0001"] });
  await runAdvisoryTrack(OPTIONS, quiet.deps);
  assertEquals(quiet.store.get(7)!.comments, []);
  assertStringIncludes(
    quiet.store.get(7)!.body,
    "- Active exploitation: not listed",
  );
});

Deno.test("an unreadable exploited catalogue writes nothing, and is not needed without a CVE id (Issue #5939)", async () => {
  const h = harness({
    issues: [{ number: 7, body: MARKER, author: BOT }],
    osvFetch: withCve(),
    exploited: null,
  });
  const r = await runAdvisoryTrack(OPTIONS, h.deps);
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "exploited vulnerabilities catalogue");
  assert(h.untouched());

  const noCve = harness({ exploited: null });
  assertEquals((await runAdvisoryTrack(OPTIONS, noCve.deps)).success, true);
  assertStringIncludes(
    noCve.store.get(1)!.body,
    "- Active exploitation: unknown (the advisory has no CVE id to look up)",
  );
});

Deno.test("only a private repository's issue says how the package is reached (Issue #5939)", async () => {
  const files = {
    [LOCK]: JSON.stringify({
      version: "5",
      specifiers: { "npm:payroll-kit@1": "1.0.0" },
      npm: {
        "payroll-kit@1.0.0": { dependencies: ["lodash"] },
        "lodash@4.17.20": { integrity: "sha512-abc" },
      },
    }),
    "worker/deno/deno.json": CONFIG,
  };
  const own = harness({ files });
  await runAdvisoryTrack(OPTIONS, own.deps);
  assertStringIncludes(
    own.store.get(1)!.body,
    "- Exposure: npm:payroll-kit@1.0.0 -> npm:lodash@4.17.20, specifier -> npm:payroll-kit@1.0.0\n",
  );
  assertStringIncludes(
    own.store.get(1)!.body,
    "- Handling: internal vulnerability record",
  );

  const open = harness({ files, visibility: "PUBLIC" });
  await runAdvisoryTrack(OPTIONS, open.deps);
  const body = open.store.get(1)!.body;
  assertEquals(body.includes("payroll-kit"), false);
  assertStringIncludes(body, "- Exposure: withheld in a public repository");
  assertStringIncludes(body, "- Handling: public issue");
});

Deno.test("--locks-root tracks nested deno.lock files as one issue naming each (Issue #5939)", async () => {
  const h = harness({
    dirs: {
      repo: [file("deno.lock"), file("deno.json"), dir("tools"), dir(".git")],
      "repo/tools": [dir("gen")],
      "repo/tools/gen": [file("deno.lock"), file("deno.jsonc")],
    },
    files: {
      "repo/deno.lock": lockText([]),
      "repo/deno.json": CONFIG,
      "repo/tools/gen/deno.lock": lockText(["lodash@4.17.20"]),
      "repo/tools/gen/deno.jsonc":
        `{ // a comment\n "minimumDependencyAge": "P1D" }`,
    },
  });
  const r = await runAdvisoryTrack({ repo: REPO, locksRoot: "repo" }, h.deps);
  assertEquals(r.success, true, r.message);
  assertEquals(h.store.size, 1);
  assertStringIncludes(
    h.store.get(1)!.body,
    "- Inventories: tools/gen/deno.lock\n",
  );
  assertStringIncludes(
    r.message,
    "scanned 2 lockfiles: deno.lock, tools/gen/deno.lock",
  );
});

Deno.test("--locks-root fails and writes nothing on an unreadable directory or no deno.lock (Issue #5939)", async () => {
  const issues = [{ number: 7, body: MARKER, author: BOT }];
  const unreadable = harness({
    issues,
    dirs: { repo: [file("deno.lock"), dir("tools")] },
    files: { "repo/deno.lock": lockText([]) },
  });
  const r1 = await runAdvisoryTrack(
    { repo: REPO, locksRoot: "repo" },
    unreadable.deps,
  );
  assertEquals(r1.success, false);
  assertStringIncludes(r1.message, "repo/tools");
  assert(unreadable.untouched());

  const none = harness({ issues, dirs: { repo: [file("README.md")] } });
  const r2 = await runAdvisoryTrack(
    { repo: REPO, locksRoot: "repo" },
    none.deps,
  );
  assertEquals(r2.success, false);
  assertStringIncludes(r2.message, "no deno.lock");
  assert(none.untouched());

  const both = await runAdvisoryTrack(
    { ...OPTIONS, locksRoot: "repo" },
    none.deps,
  );
  assertStringIncludes(both.message, "exactly one of --locks");
});

Deno.test("two overlapping runs that both file an issue are reconciled to the oldest by the next run (Issue #5939)", async () => {
  const h = harness({});
  // Both runs list the issues before either has filed one.
  let listed = 0;
  let release = () => {};
  const bothListed = new Promise<void>((resolve) => (release = resolve));
  const gh = h.deps.gh;
  const overlapping = {
    ...h.deps,
    gh: async (args: string[], stdin?: string) => {
      const result = await gh(args, stdin);
      if (args[1] === "list") {
        if (++listed === 2) release();
        await bothListed;
      }
      return result;
    },
  };
  await Promise.all([
    runAdvisoryTrack(OPTIONS, overlapping),
    runAdvisoryTrack(OPTIONS, overlapping),
  ]);
  assertEquals(h.open().map((i) => i.number), [1, 2]);

  assertEquals((await runAdvisoryTrack(OPTIONS, h.deps)).success, true);
  assertEquals(h.open().map((i) => i.number), [1]);
  assertEquals(h.store.get(2)!.comments, [
    "Duplicate of #1 (Issue #5717 advisory tracking).",
  ]);
});
