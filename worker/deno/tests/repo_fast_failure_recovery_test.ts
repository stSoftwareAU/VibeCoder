import { assert, assertEquals } from "@std/assert";
import {
  escalateRepeatCloneCorruption,
  formatFastFailureCommentMarker,
  formatRepoFastFailureMarker,
  formatRepoFastFailureReleasedMarker,
  formatRepoFastFailureTallyBody,
  parseFastFailureCommentMarker,
} from "../lib/repo_fast_failure_issue.ts";
import {
  createFleetDiagnosticCache,
  describeRepoFastFailureBackOffs,
  type FleetDiagnosticCache,
  lookupFleetDiagnosticBackOffs,
  resolveRepoFastFailurePolicy,
} from "../lib/repo_fast_failure_tracker.ts";
import { createRepoFastFailureGhStub } from "./support/repo_fast_failure_github.ts";

const RELEASED = formatRepoFastFailureReleasedMarker("acme/widgets");

const REPO = "acme/widgets";
const NOW = 1_800_000_000;
const POLICY = resolveRepoFastFailurePolicy();
const BODY = `${formatRepoFastFailureMarker(REPO)}\n\n**Backed off** at ${
  new Date(NOW * 1000).toISOString()
}: 3 fast failures across the fleet in the last 24 h (threshold 3). Every host now skips ${REPO} until this issue is closed.\n\n${
  formatRepoFastFailureTallyBody(REPO, POLICY)
}`;

function event(
  phase: string | undefined,
  reason: string,
  author = "vibe-bot",
  ageSeconds = 10,
) {
  const at = new Date((NOW - ageSeconds) * 1000).toISOString();
  const marker = formatFastFailureCommentMarker({
    host: "host-a",
    at,
    issue: `${REPO}#7`,
  });
  return {
    body: `${marker}\n${phase ? `${phase} after 12s: ` : ""}${reason}`,
    user: { login: author },
    created_at: at,
  };
}

interface LookupOptions {
  /** Refuses `gh search issues` with this message, as a later lookup might. */
  searchError?: string;
  /** Refuses `issue edit` with this message. */
  editError?: string;
  /** Refuses `issue view` (the release's body re-read) with this message. */
  viewError?: string;
  /** Answers `issue view` with this raw stdout instead of the body. */
  viewResponse?: string;
  /** Replaces the body the first time it is re-read, as another host would. */
  changeBeforeView?: string;
  /**
   * Comments another host records at the first body re-read (`view`) or at
   * the first body edit (`edit`): the tally gains them without the issue
   * body changing, as `recordRepoFastFailureTally` leaves a backed-off body.
   */
  lateComments?: { at: "view" | "edit"; comments: unknown[] };
  /** Refuses the comment read made after the first body edit. */
  commentsErrorAfterEdit?: string;
}

/**
 * A lookup over one diagnostic issue whose body is stateful: `issue search`
 * returns the current body, `issue view` re-reads it and `issue edit`
 * replaces it. Every gh call is recorded in `calls`, and `issue comment`
 * is recorded in `posted`, so a test can assert that no comment is made.
 */
function lookup(
  comments: unknown,
  body = BODY,
  fail: boolean | string = false,
  repeatPages = false,
  options: LookupOptions = {},
) {
  const warnings: string[] = [];
  const edits: string[] = [];
  const posted: string[] = [];
  const calls: string[][] = [];
  let current = body;
  let viewed = false;
  let late = false;
  let edited = false;
  const read = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "search") {
      if (options.searchError !== undefined) {
        throw new Error(options.searchError);
      }
      return JSON.stringify([{
        number: 99,
        body: current,
        author: { login: "vibe-bot" },
        state: "open",
        repository: { nameWithOwner: REPO },
      }]);
    }
    if (args[0] === "issue" && args[1] === "view") {
      if (options.viewError !== undefined) throw new Error(options.viewError);
      if (options.viewResponse !== undefined) return options.viewResponse;
      if (options.changeBeforeView !== undefined && !viewed) {
        current = options.changeBeforeView;
      }
      if (!viewed && options.lateComments?.at === "view") late = true;
      viewed = true;
      return JSON.stringify({ body: current });
    }
    if (args[0] === "issue" && args[1] === "edit") {
      if (options.editError !== undefined) throw new Error(options.editError);
      current = args[args.indexOf("--body") + 1]!;
      edits.push(current);
      if (!edited && options.lateComments?.at === "edit") late = true;
      edited = true;
      return "";
    }
    if (args[0] === "issue" && args[1] === "comment") {
      posted.push(args[args.indexOf("--body") + 1]!);
      return "";
    }
    if (
      args[0] === "api" &&
      args[1]?.startsWith(`repos/${REPO}/issues/99/comments?per_page=100&page=`)
    ) {
      if (typeof fail === "string") return fail;
      if (fail) throw new Error("HTTP 403: comments unavailable");
      if (edited && options.commentsErrorAfterEdit !== undefined) {
        throw new Error(options.commentsErrorAfterEdit);
      }
      const all = late
        ? [...(comments as unknown[]), ...options.lateComments!.comments]
        : comments;
      return JSON.stringify(
        repeatPages || args[1].endsWith("&page=1") ? all : [],
      );
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  const fleet = (
    cache: FleetDiagnosticCache = createFleetDiagnosticCache(),
  ) => ({
    owners: () => ["acme"],
    ghCommandFn: read,
    cache,
    fleetAuthors: ["vibe-bot"],
    warn: (m: string) => warnings.push(m),
  });
  const scanAt = (
    now: number,
    cache?: FleetDiagnosticCache,
    recheckSeconds?: number,
  ) =>
    lookupFleetDiagnosticBackOffs({
      ...fleet(cache),
      nowSeconds: () => now,
      recheckSeconds,
    });
  const scan = () => scanAt(NOW);
  return {
    scan,
    scanAt,
    fleet,
    warnings,
    edits,
    posted,
    calls,
    body: () => current,
  };
}

const ADMIN_REFUSALS = (count: number) =>
  Array.from(
    { length: count },
    () => event("admin_only_repair", "HTTP 404: Not Found"),
  );

Deno.test("fleet backoff - legacy admin tallies release independent work on restart without deleting history", async () => {
  const comments = ADMIN_REFUSALS(48);
  const before = structuredClone(comments);
  const h = lookup(comments);
  const first = await h.scan();
  assertEquals([...first.backedOff.keys()], []);
  assertEquals(first.failedOwners, []);
  assertEquals(first.released.get(REPO)?.outcome, "released");
  for (let restart = 0; restart < 2; restart++) {
    const result = await h.scan();
    assertEquals([...result.backedOff.keys()], []);
    assertEquals(result.failedOwners, []);
  }
  assertEquals(
    comments,
    before,
    "the marker comments are history, not deleted",
  );
  assertEquals(
    h.body(),
    `${formatRepoFastFailureTallyBody(REPO, POLICY)}\n\n` +
      "**Back-off released** at 2027-01-15T08:00:00.000Z: 48 admin-only " +
      "repair refusals scoped to their action, 0 repository or unknown " +
      "failures (threshold 3). The marker comments remain as evidence. " +
      `${RELEASED} The removed explanation was:\n` +
      "> **Backed off** at 2027-01-15T08:00:00.000Z: 3 fast failures across " +
      "the fleet in the last 24 h (threshold 3). Every host now skips " +
      "acme/widgets until this issue is closed.",
  );
  assert(!h.body().includes(formatRepoFastFailureMarker(REPO)));
  assertEquals(
    h.edits.length,
    1,
    "the release is written once, not on restart",
  );
  assertEquals(h.posted, [], "no release comment is posted");
});

const REPOSITORY_FAILURES = (count: number) =>
  Array.from(
    { length: count },
    () => event(undefined, "clone failed: repository unavailable"),
  );

Deno.test("fleet backoff - threshold failures recorded after the lookup read the comments keep the hold, not release it", async () => {
  const h = lookup(ADMIN_REFUSALS(48), BODY, false, false, {
    lateComments: { at: "view", comments: REPOSITORY_FAILURES(3) },
  });
  const result = await h.scan();
  assertEquals([...result.backedOff.keys()], [REPO]);
  assertEquals([...result.released.keys()], []);
  assertEquals(h.edits, [], "a tally that still holds is not edited");
  assertEquals(h.body(), BODY);
  // A fresh-process lookup (new cache) still holds the repository.
  const restart = await h.scan();
  assertEquals([...restart.backedOff.keys()], [REPO]);
  assertEquals(h.edits, []);
});

Deno.test("fleet backoff - threshold failures recorded between the tally check and the release edit restore the hold", async () => {
  const h = lookup(ADMIN_REFUSALS(48), BODY, false, false, {
    lateComments: { at: "edit", comments: REPOSITORY_FAILURES(3) },
  });
  const result = await h.scan();
  assertEquals([...result.backedOff.keys()], [REPO]);
  assertEquals([...result.released.keys()], []);
  assertEquals(h.edits.length, 2, "released, then restored");
  assertEquals(h.body(), BODY, "the durable marker is back");
  assertEquals(h.posted, []);
  // A fresh-process lookup (new cache) still holds the repository.
  const restart = await h.scan();
  assertEquals([...restart.backedOff.keys()], [REPO]);
  assertEquals(h.edits.length, 2);
  assertEquals(h.body(), BODY);
});

Deno.test("fleet backoff - a release whose confirming tally read fails is put back and holds the repository", async () => {
  const h = lookup(ADMIN_REFUSALS(48), BODY, false, false, {
    commentsErrorAfterEdit: "HTTP 502: Bad Gateway",
  });
  const result = await h.scan();
  assertEquals([...result.backedOff.keys()], [REPO]);
  assertEquals([...result.released.keys()], []);
  assertEquals(h.edits.length, 2);
  assertEquals(h.body(), BODY);
  assert(
    h.warnings.some((w) =>
      w.includes("HTTP 502") && w.includes("the repository stays held")
    ),
    h.warnings.join("\n"),
  );
});

Deno.test("fleet backoff - a refused release edit leaves the repository unheld, names the cause and posts nothing", async () => {
  const h = lookup(ADMIN_REFUSALS(48), BODY, false, false, {
    editError: "HTTP 403: Resource not accessible by integration",
  });
  const result = await h.scan();
  assertEquals([...result.backedOff.keys()], []);
  assertEquals(result.failedOwners, []);
  const release = result.released.get(REPO);
  assertEquals(release?.outcome, "failed");
  assert(release?.cause?.includes("HTTP 403"), String(release?.cause));
  assert(
    h.warnings.some((w) => w.includes("HTTP 403")),
    h.warnings.join("\n"),
  );
  assert(
    h.warnings.some((w) => w.includes("the repository is not held")),
    h.warnings.join("\n"),
  );
  assertEquals(h.body(), BODY);
  assertEquals(h.posted, []);
});

Deno.test("fleet backoff - a tally body changed between the search and the re-read is not released", async () => {
  const changed = `${BODY}\n\nedited by another host`;
  const h = lookup(ADMIN_REFUSALS(48), BODY, false, false, {
    changeBeforeView: changed,
  });
  const result = await h.scan();
  assertEquals([...result.backedOff.keys()], []);
  assertEquals(result.released.get(REPO)?.outcome, "skipped");
  assertEquals(h.edits, []);
  assertEquals(h.posted, []);
  assertEquals(h.body(), changed);
});

Deno.test("fleet backoff - a tally body changed to a repeat clone corruption between the search and the re-read is held, not released", async () => {
  const cloneBody = `${
    formatRepoFastFailureMarker(REPO)
  }\n\n**Backed off** at ${
    new Date(NOW * 1000).toISOString()
  }: the clone of ${REPO} corrupted twice within 24 h on host-a (repeat clone corruption).\n\n${
    formatRepoFastFailureTallyBody(REPO, POLICY)
  }`;
  const h = lookup(ADMIN_REFUSALS(48), BODY, false, false, {
    changeBeforeView: cloneBody,
  });
  const result = await h.scan();
  assertEquals([...result.backedOff.keys()], [REPO]);
  assertEquals(result.released.size, 0);
  assertEquals(h.edits, []);
  assertEquals(h.posted, []);
  assertEquals(h.body(), cloneBody);
});

Deno.test("fleet backoff - repository failures, a clone-corruption body or unreadable evidence are never released", async () => {
  const cloneBody = `${
    formatRepoFastFailureMarker(REPO)
  }\n\n**Backed off** at ${
    new Date(NOW * 1000).toISOString()
  }: the clone of ${REPO} corrupted twice within 24 h on host-a (repeat clone corruption).\n\n${
    formatRepoFastFailureTallyBody(REPO, POLICY)
  }`;
  const cases: [string, unknown[], string, boolean][] = [
    [
      "repository failures reach the threshold",
      [
        ...ADMIN_REFUSALS(48),
        ...Array.from(
          { length: POLICY.threshold },
          () => event("setup", "clone failed"),
        ),
      ],
      BODY,
      false,
    ],
    ["a repeat clone corruption body", ADMIN_REFUSALS(48), cloneBody, false],
    ["the tally comments are unreadable", ADMIN_REFUSALS(48), BODY, true],
  ];
  for (const [name, comments, body, fail] of cases) {
    const h = lookup(comments, body, fail);
    const result = await h.scan();
    assertEquals([...result.backedOff.keys()], [REPO], name);
    assertEquals(result.released.size, 0, name);
    assertEquals(h.edits, [], name);
    assertEquals(h.posted, [], name);
    assertEquals(h.body(), body, name);
  }
});

Deno.test("fleet backoff - an unreadable release re-read keeps the repository unheld and names the cause", async () => {
  const h = lookup(ADMIN_REFUSALS(48), BODY, false, false, {
    viewError: "HTTP 404: Not Found",
  });
  const result = await h.scan();
  assertEquals([...result.backedOff.keys()], []);
  const release = result.released.get(REPO);
  assertEquals(release?.outcome, "failed");
  assert(release?.cause?.includes("re-read failed"), String(release?.cause));
  assert(release?.cause?.includes("HTTP 404"), String(release?.cause));
  assertEquals(h.edits, []);
  assertEquals(h.posted, []);
  assertEquals(h.body(), BODY);
  const warning = h.warnings.find((w) => w.includes("HTTP 404"));
  assert(warning?.includes("re-read failed"), h.warnings.join("\n"));
  assert(
    warning?.includes("the repository is not held"),
    h.warnings.join("\n"),
  );
});

Deno.test("fleet backoff - a release re-read without a body string is a failed release, never an edit", async () => {
  const h = lookup(ADMIN_REFUSALS(48), BODY, false, false, {
    viewResponse: "{}",
  });
  const result = await h.scan();
  assertEquals([...result.backedOff.keys()], []);
  const release = result.released.get(REPO);
  assertEquals(release?.outcome, "failed");
  assert(
    release?.cause?.includes("expected a string body"),
    String(release?.cause),
  );
  assertEquals(h.edits, []);
  assertEquals(h.body(), BODY);
  assert(
    h.warnings.some((w) => w.includes("expected a string body")),
    h.warnings.join("\n"),
  );
});

Deno.test("fleet backoff - a released tally is replayed from the cache inside the recheck window with no gh call", async () => {
  const h = lookup(ADMIN_REFUSALS(48));
  const cache = createFleetDiagnosticCache();
  const first = await h.scanAt(NOW, cache);
  assertEquals(first.released.get(REPO)?.outcome, "released");
  const callsAfterFirst = h.calls.length;
  const replay = await h.scanAt(NOW + 599, cache);
  assertEquals(replay.released.get(REPO), first.released.get(REPO));
  assertEquals(h.calls.length, callsAfterFirst, "no gh call inside the window");
  assertEquals(h.edits.length, 1);
  assertEquals(h.warnings, []);
});

Deno.test("fleet backoff - after the window a failed search replays the last good release and says so", async () => {
  const options: LookupOptions = {};
  const h = lookup(ADMIN_REFUSALS(48), BODY, false, false, options);
  const cache = createFleetDiagnosticCache();
  const first = await h.scanAt(NOW, cache, 600);
  assertEquals(first.released.get(REPO)?.outcome, "released");
  options.searchError = "HTTP 500: Server Error";
  const later = await h.scanAt(NOW + 601, cache, 600);
  assertEquals([...later.backedOff.keys()], []);
  assertEquals(later.released.get(REPO), first.released.get(REPO));
  assertEquals(h.edits.length, 1);
  assert(
    h.warnings.some((w) =>
      w.includes("HTTP 500") && w.includes("keeping the last good result")
    ),
    h.warnings.join("\n"),
  );
});

Deno.test("fleet backoff - a later breach and a second action release keep the first release record", async () => {
  const first = lookup(ADMIN_REFUSALS(48));
  assertEquals((await first.scan()).released.get(REPO)?.outcome, "released");
  const record1 =
    "**Back-off released** at 2027-01-15T08:00:00.000Z: 48 admin-only repair " +
    "refusals scoped to their action, 0 repository or unknown failures " +
    "(threshold 3). The marker comments remain as evidence. " +
    `${RELEASED} The removed explanation was:\n` +
    "> **Backed off** at 2027-01-15T08:00:00.000Z: 3 fast failures across " +
    "the fleet in the last 24 h (threshold 3). Every host now skips " +
    "acme/widgets until this issue is closed.";
  const released = `${
    formatRepoFastFailureTallyBody(REPO, POLICY)
  }\n\n${record1}`;
  assertEquals(first.body(), released);

  // A later threshold breach prepends the back-off in front of the tally
  // body, as recordRepoFastFailureTally's step 5 does. The tally marker stays
  // third, so the lookup still recognises the ordinary back-off.
  const reBackedOff = `${formatRepoFastFailureMarker(REPO)}\n\n` +
    "**Backed off** at 2027-01-15T09:00:00.000Z: 48 fast failures across " +
    "the fleet in the last 24 h (threshold 3). Hosts recheck the tally " +
    "before skipping acme/widgets: proven action refusals can release this " +
    "hold, which removes this back-off from the body and appends a release " +
    "record quoting it; the marker comments and any such release record " +
    "remain as evidence." +
    `\n\n${released}`;
  const second = lookup(ADMIN_REFUSALS(48), reBackedOff);
  const result = await second.scanAt(NOW + 3600);
  assertEquals(result.released.get(REPO)?.outcome, "released");
  assertEquals(second.edits.length, 1);
  assertEquals(
    second.body(),
    `${formatRepoFastFailureTallyBody(REPO, POLICY)}\n\n${record1}\n\n` +
      "**Back-off released** at 2027-01-15T09:00:00.000Z: 48 admin-only " +
      "repair refusals scoped to their action, 0 repository or unknown " +
      "failures (threshold 3). The marker comments remain as evidence. " +
      `${RELEASED} The removed explanation was:\n` +
      "> **Backed off** at 2027-01-15T09:00:00.000Z: 48 fast failures across " +
      "the fleet in the last 24 h (threshold 3). Hosts recheck the tally " +
      "before skipping acme/widgets: proven action refusals can release this " +
      "hold, which removes this back-off from the body and appends a release " +
      "record quoting it; the marker comments and any such release record " +
      "remain as evidence.",
  );
  assertEquals(second.posted, []);
});

Deno.test("describeRepoFastFailureBackOffs - the cycle line names the released hold", async () => {
  const h = lookup(ADMIN_REFUSALS(48));
  const workDir = await Deno.makeTempDir();
  try {
    const line = await describeRepoFastFailureBackOffs({
      workDir,
      nowSeconds: () => NOW,
      fleetDiagnostics: h.fleet(),
    });
    assertEquals(
      line,
      "repo-fast-failures: acme/widgets: fleet back-off released — 48 admin-only repair refusals scoped to their action, 0 repository or unknown failures (threshold 3) (acme/widgets#99)",
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("fleet backoff - the release names the all-time repository count the decision used, not the in-window count", async () => {
  // Two fleet-authored setup failures dated outside the window: the in-window
  // tally.count is 0 but the all-time tally.repositoryCount the release
  // decision compares with the threshold is 2. The record and the health
  // line must both show 2.
  const outsideWindow = POLICY.windowSeconds + 3600;
  const comments = [
    ...ADMIN_REFUSALS(5),
    event("setup", "git clone failed", "vibe-bot", outsideWindow),
    event("setup", "git clone failed", "vibe-bot", outsideWindow),
  ];
  const counts = "5 admin-only repair refusals scoped to their action, " +
    "2 repository or unknown failures (threshold 3)";
  const h = lookup(comments);
  const workDir = await Deno.makeTempDir();
  try {
    const line = await describeRepoFastFailureBackOffs({
      workDir,
      nowSeconds: () => NOW,
      fleetDiagnostics: h.fleet(),
    });
    assertEquals(
      line,
      `repo-fast-failures: acme/widgets: fleet back-off released — ${counts} (acme/widgets#99)`,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
  assertEquals(h.edits.length, 1);
  assertEquals(
    h.body(),
    `${formatRepoFastFailureTallyBody(REPO, POLICY)}\n\n` +
      `**Back-off released** at 2027-01-15T08:00:00.000Z: ${counts}. The ` +
      `marker comments remain as evidence. ${RELEASED} The removed explanation was:\n` +
      "> **Backed off** at 2027-01-15T08:00:00.000Z: 3 fast failures across " +
      "the fleet in the last 24 h (threshold 3). Every host now skips " +
      "acme/widgets until this issue is closed.",
  );
  const again = await lookup(comments).scan();
  assertEquals(again.released.get(REPO)?.repositoryCount, 2);
});

Deno.test("fleet backoff - malformed or incomplete evidence cannot clear a hold", async () => {
  const admin = event("admin_only_repair", "HTTP 404");
  for (
    const [comments, cause] of [
      [{}, "Expected a comments array"],
      [[{}], "missing body"],
      [[{ ...admin, user: null }], "no readable author"],
      [
        [{ ...admin, body: '<!-- vibe-fast-failure host="unfinished' }],
        "malformed fast-failure tally marker",
      ],
      [[{
        ...admin,
        body: admin.body.replace(
          new Date((NOW - 10) * 1000).toISOString(),
          "not-a-date",
        ),
      }], "timestamp is unreadable"],
      [
        [{ ...admin, body: admin.body.replace(`${REPO}#7`, "acme/other#7") }],
        "different repository",
      ],
    ] as const
  ) {
    const h = lookup(comments);
    assertEquals([...(await h.scan()).backedOff.keys()], [REPO]);
    assert(h.warnings.some((w) => w.includes(cause)), h.warnings.join("\n"));
  }
  const empty = lookup([], BODY, "");
  assertEquals([...(await empty.scan()).backedOff.keys()], [REPO]);
  assert(empty.warnings.some((w) => w.includes("empty comments response")));

  const full = lookup(
    Array.from({ length: 100 }, () => admin),
    BODY,
    false,
    true,
  );
  assertEquals([...(await full.scan()).backedOff.keys()], [REPO]);
  assert(full.warnings.some((w) => w.includes("exceeded 20 pages")));
  // Complete, valid evidence is the allowed control for the same hold.
  assertEquals([
    ...(await lookup([admin, admin, admin]).scan()).backedOff.keys(),
  ], []);
});

Deno.test("fleet backoff - a genuine hold does not lapse with the window; fewer old events release it", async () => {
  const old = POLICY.windowSeconds + 3600;
  const admin = event("admin_only_repair", "HTTP 404: Not Found");
  const setup = () => event("setup", "clone failed", "vibe-bot", old);
  const held = Array.from({ length: POLICY.threshold }, setup);
  assertEquals([
    ...(await lookup([admin, ...held]).scan()).backedOff.keys(),
  ], [REPO]);
  const fewer = held.slice(0, POLICY.threshold - 1);
  assertEquals([
    ...(await lookup([admin, ...fewer]).scan()).backedOff.keys(),
  ], []);
});

Deno.test("fleet backoff - genuine setup, ambiguous and mixed legacy failures still back off", async () => {
  for (
    const comments of [
      [
        event("setup", "clone failed"),
        event("setup", "clone failed"),
        event("setup", "clone failed"),
      ],
      [
        event(undefined, "HTTP 404"),
        event(undefined, "HTTP 404"),
        event(undefined, "HTTP 404"),
      ],
      [
        event("admin_only_repair", "404"),
        event("setup", "clone failed"),
        event("setup", "clone failed"),
        event("setup", "clone failed"),
      ],
    ]
  ) {
    const result = await lookup(comments).scan();
    assertEquals([...result.backedOff.keys()], [REPO]);
  }
});

Deno.test("fleet backoff - an unreadable tally and immediate clone corruption are never cleared", async () => {
  const comments = Array.from(
    { length: 3 },
    () => event("admin_only_repair", "HTTP 404"),
  );
  const h = lookup(comments, BODY, true);
  assertEquals([...(await h.scan()).backedOff.keys()], [REPO]);
  assert(h.warnings.some((w) => w.includes("HTTP 403: comments unavailable")));
  const cloneBody = `${
    formatRepoFastFailureMarker(REPO)
  }\n\n**Backed off** at ${
    new Date(NOW * 1000).toISOString()
  }: the clone of ${REPO} corrupted twice within 24 h on host-a (repeat clone corruption).\n\n${
    formatRepoFastFailureTallyBody(REPO, POLICY)
  }`;
  assertEquals(
    [...(await lookup(comments, cloneBody).scan()).backedOff.keys()],
    [REPO],
  );
});

Deno.test("fleet backoff - a repeat clone corruption on an action-released tally holds the repository", async () => {
  const comments = Array.from(
    { length: 3 },
    () => event("admin_only_repair", "HTTP 404"),
  );
  // Control: the ordinary action-only back-off is released.
  assertEquals([...(await lookup(comments).scan()).backedOff.keys()], []);

  const stub = createRepoFastFailureGhStub(500, REPO);
  stub.seedIssue(99, BODY, "vibe-bot");
  const decision = await escalateRepeatCloneCorruption({
    repo: REPO,
    failedIssueNumber: 42,
    repeat: {
      repo: REPO,
      host: "host-b",
      previousAt: "2026-10-01T00:00:00.000Z",
      previousGitMessage: "first corruption",
      aside: "/work/acme.corrupt",
      currentAt: "2026-10-01T01:00:00.000Z",
      currentGitMessage: "second corruption",
    },
    policy: POLICY,
    fleetAuthors: ["vibe-bot"],
    ghFn: stub.ghFn,
    nowSeconds: () => NOW,
    recordFiling: () => Promise.resolve(true),
    recordFault: () => {},
    error: () => {},
  });
  assertEquals(decision.action, "escalated");
  const body = stub.issues.get(99)!.body;
  assert(body.includes("(repeat clone corruption)"), body);
  assert(body.includes(" fast failures across the fleet in the last "), body);
  assertEquals(
    [...(await lookup(comments, body).scan()).backedOff.keys()],
    [REPO],
  );
});

Deno.test("fleet backoff - quoted markers and quoted action names do not exclude real failures", async () => {
  const marker = formatFastFailureCommentMarker({
    host: "host",
    at: new Date(NOW * 1000).toISOString(),
    issue: `${REPO}#7`,
  });
  for (
    const body of [
      `see ${marker}`,
      `\`${marker}\``,
      `worker text\n${marker}\nadmin_only_repair after 12s: 404`,
    ]
  ) {
    assertEquals(parseFastFailureCommentMarker(body), undefined);
  }
  const h = lookup([
    event("setup", "admin_only_repair after 12s: 404"),
    event(undefined, "agent said admin_only_repair"),
    event(undefined, "HTTP 404"),
  ]);
  assertEquals([...(await h.scan()).backedOff.keys()], [REPO]);
});

// ---------------------------------------------------------------------------
// Issue #5727 review: races around a durable release, driven through the
// stateful GitHub issue fake and the real tally writers.
// ---------------------------------------------------------------------------

const CLONE_REPEAT = {
  repo: REPO,
  host: "host-b",
  previousAt: "2026-10-01T00:00:00.000Z",
  previousGitMessage: "first corruption",
  aside: "/work/acme.corrupt",
  currentAt: "2026-10-01T01:00:00.000Z",
  currentGitMessage: "second corruption",
};

/**
 * The stateful fake with the fleet search added, and a hook that runs once
 * immediately before the release edit (the first body edit that drops the
 * back-off marker). `failEdits` refuses that many later body edits.
 */
function statefulFleet(
  comments: ReturnType<typeof event>[],
  options: {
    beforeReleaseEdit?: (
      stub: ReturnType<typeof createRepoFastFailureGhStub>,
    ) => Promise<void>;
    failEditsAfterRelease?: number;
  } = {},
) {
  const stub = createRepoFastFailureGhStub(500, REPO);
  stub.seedIssue(99, BODY, "vibe-bot");
  stub.issues.get(99)!.comments.push(...comments.map((c) => ({
    author: c.user.login,
    body: c.body,
    createdAt: c.created_at,
  })));
  const warnings: string[] = [];
  let released = false;
  let failEdits = options.failEditsAfterRelease ?? 0;
  const ghFn = async (args: string[]): Promise<string> => {
    if (args[0] === "search") {
      return JSON.stringify([...stub.issues.values()].map((issue) => ({
        number: issue.number,
        body: issue.body,
        author: { login: issue.author },
        state: "open",
        repository: { nameWithOwner: REPO },
      })));
    }
    if (args[0] === "issue" && args[1] === "edit" && args.includes("--body")) {
      const next = args[args.indexOf("--body") + 1]!;
      if (!released && !next.includes(formatRepoFastFailureMarker(REPO))) {
        released = true;
        await options.beforeReleaseEdit?.(stub);
      } else if (released && failEdits > 0) {
        failEdits--;
        throw new Error("HTTP 502: Bad Gateway");
      }
    }
    return stub.ghFn(args);
  };
  /** A lookup with a fresh cache, as a restarted worker or another host makes. */
  const freshLookup = () =>
    lookupFleetDiagnosticBackOffs({
      owners: () => ["acme"],
      ghCommandFn: ghFn,
      cache: createFleetDiagnosticCache(),
      fleetAuthors: ["vibe-bot"],
      warn: (m: string) => warnings.push(m),
      nowSeconds: () => NOW,
    });
  return { stub, freshLookup, warnings, body: () => stub.issues.get(99)!.body };
}

Deno.test("fleet backoff - a repeat clone corruption escalated between the release re-read and edit keeps its hold", async () => {
  const h = statefulFleet(ADMIN_REFUSALS(48), {
    beforeReleaseEdit: async (stub) => {
      const decision = await escalateRepeatCloneCorruption({
        repo: REPO,
        failedIssueNumber: 42,
        repeat: CLONE_REPEAT,
        policy: POLICY,
        fleetAuthors: ["vibe-bot"],
        ghFn: stub.ghFn,
        nowSeconds: () => NOW,
        recordFiling: () => Promise.resolve(true),
        recordFault: () => {},
        error: () => {},
      });
      assertEquals(decision.action, "escalated");
      assert(
        decision.action === "escalated" && decision.backedOff &&
          decision.commentPosted && decision.labelAdded,
      );
    },
  });
  const first = await h.freshLookup();
  assertEquals([...first.backedOff.keys()], [REPO]);
  assertEquals([...first.released.keys()], []);
  assert(h.body().includes(formatRepoFastFailureMarker(REPO)), h.body());
  // A fresh-process lookup still holds: the escalation comment is evidence
  // no action refusal can lift.
  const restart = await h.freshLookup();
  assertEquals([...restart.backedOff.keys()], [REPO]);
  assertEquals([...restart.released.keys()], []);
  assert(h.body().includes(formatRepoFastFailureMarker(REPO)), h.body());
});

Deno.test("fleet backoff - a released body whose clone escalation comment came later holds and gets its marker back", async () => {
  const h = statefulFleet(ADMIN_REFUSALS(48));
  const first = await h.freshLookup();
  assertEquals(first.released.get(REPO)?.outcome, "released");
  assert(h.body().includes(RELEASED), h.body());
  // The escalation runs on the released body after the release confirmed.
  const decision = await escalateRepeatCloneCorruption({
    repo: REPO,
    failedIssueNumber: 42,
    repeat: CLONE_REPEAT,
    policy: POLICY,
    fleetAuthors: ["vibe-bot"],
    ghFn: h.stub.ghFn,
    nowSeconds: () => NOW,
    recordFiling: () => Promise.resolve(true),
    recordFault: () => {},
    error: () => {},
  });
  assertEquals(decision.action, "escalated");
  // Its body edit is lost (as a stale release would overwrite it); only the
  // comment remains.
  const issue = h.stub.issues.get(99)!;
  const releasedBody = issue.body.slice(
    issue.body.indexOf(
      "\n\n",
      issue.body.indexOf("(repeat clone corruption)"),
    ) + 2,
  );
  issue.body = releasedBody;
  assert(!issue.body.includes(formatRepoFastFailureMarker(REPO)), issue.body);
  const restart = await h.freshLookup();
  assertEquals([...restart.backedOff.keys()], [REPO]);
  assert(h.body().includes(formatRepoFastFailureMarker(REPO)), h.body());
  assert(
    h.warnings.some((w) => w.includes("holds again (repeat clone corruption)")),
    h.warnings.join("\n"),
  );
  const again = await h.freshLookup();
  assertEquals([...again.backedOff.keys()], [REPO]);
});

const RESTORED_AT = new Date(NOW * 1000).toISOString();
const OLD_SECONDS = 25 * 3600;

Deno.test("fleet backoff - a released tally put on hold again names the all-time count, not an in-window one", async () => {
  // Two setup failures older than the 24 h window, then one inside it.
  const h = statefulFleet([
    ...ADMIN_REFUSALS(48),
    event(
      undefined,
      "clone failed: repository unavailable",
      "vibe-bot",
      OLD_SECONDS,
    ),
    event(
      undefined,
      "clone failed: repository unavailable",
      "vibe-bot",
      OLD_SECONDS,
    ),
  ]);
  assertEquals((await h.freshLookup()).released.get(REPO)?.outcome, "released");
  const [late] = REPOSITORY_FAILURES(1);
  h.stub.issues.get(99)!.comments.push({
    author: late!.user.login,
    body: late!.body,
    createdAt: late!.created_at,
  });
  const held = await h.freshLookup();
  assertEquals([...held.backedOff.keys()], [REPO]);
  assertEquals(
    h.body().split("\n\n")[1],
    `**Backed off** at ${RESTORED_AT}: the released back-off holds again ` +
      `because 3 repository or unknown fast failures are recorded on this ` +
      `tally in all (threshold 3). Every host skips ${REPO} until this ` +
      `issue is closed; the marker comments and the release record remain ` +
      `as evidence.`,
  );
  assert(
    !h.body().split("\n\n")[1]!.includes("across the fleet in the last"),
    h.body(),
  );
  // The restored hold is not an ordinary back-off: a later lookup keeps it.
  const again = await h.freshLookup();
  assertEquals([...again.backedOff.keys()], [REPO]);
  assertEquals([...again.released.keys()], []);
});

Deno.test("fleet backoff - a released tally held again by a clone escalation names that reason, not a failure count", async () => {
  const h = statefulFleet(ADMIN_REFUSALS(48));
  assertEquals((await h.freshLookup()).released.get(REPO)?.outcome, "released");
  h.stub.issues.get(99)!.comments.push({
    author: "vibe-bot",
    body:
      `<!-- needs-human-escalation: clone-corrupt-repeat:${REPO}:host-b -->\nrepeat corruption`,
    createdAt: new Date((NOW - 10) * 1000).toISOString(),
  });
  const held = await h.freshLookup();
  assertEquals([...held.backedOff.keys()], [REPO]);
  assertEquals(
    h.body().split("\n\n")[1],
    `**Backed off** at ${RESTORED_AT}: the released back-off holds again ` +
      `because a repeat clone corruption of ${REPO} is escalated on this ` +
      `tally. Every host skips ${REPO} until this issue is closed; the ` +
      `marker comments and the release record remain as evidence.`,
  );
  const explanation = h.body().split("\n\n")[1]!;
  assert(!explanation.includes("0 fast failures"), explanation);
  assert(!explanation.includes("action refusals can release"), explanation);
  const again = await h.freshLookup();
  assertEquals([...again.backedOff.keys()], [REPO]);
  assertEquals([...again.released.keys()], []);
});

Deno.test("fleet backoff - a failed restore after a late threshold breach is recovered by the next lookup", async () => {
  const h = statefulFleet(ADMIN_REFUSALS(48), {
    beforeReleaseEdit: (stub) => {
      // Another host records threshold-reaching setup failures; the body is
      // already backed off, so the writer leaves it unchanged.
      stub.issues.get(99)!.comments.push(
        ...REPOSITORY_FAILURES(3).map((c) => ({
          author: c.user.login,
          body: c.body,
          createdAt: c.created_at,
        })),
      );
      return Promise.resolve();
    },
    failEditsAfterRelease: 1,
  });
  const first = await h.freshLookup();
  assertEquals([...first.backedOff.keys()], [REPO]);
  assert(
    h.warnings.some((w) =>
      w.includes("restoring the back-off failed") && w.includes("HTTP 502")
    ),
    h.warnings.join("\n"),
  );
  // The restore failed: the body is the released one, which stays
  // discoverable through its release marker.
  assert(!h.body().includes(formatRepoFastFailureMarker(REPO)), h.body());
  assert(h.body().includes(RELEASED), h.body());
  // A restarted worker holds the repository and writes the marker back.
  const restart = await h.freshLookup();
  assertEquals([...restart.backedOff.keys()], [REPO]);
  assertEquals([...restart.released.keys()], []);
  assert(h.body().includes(formatRepoFastFailureMarker(REPO)), h.body());
  const again = await h.freshLookup();
  assertEquals([...again.backedOff.keys()], [REPO]);
});

Deno.test("fleet backoff - a sub-threshold failure recorded at the release re-read is named in the release and the health line", async () => {
  const h = lookup(ADMIN_REFUSALS(48), BODY, false, false, {
    lateComments: { at: "view", comments: REPOSITORY_FAILURES(1) },
  });
  const workDir = await Deno.makeTempDir();
  try {
    const line = await describeRepoFastFailureBackOffs({
      workDir,
      nowSeconds: () => NOW,
      fleetDiagnostics: h.fleet(),
    });
    assert(
      h.body().includes("1 repository or unknown failure (threshold 3)"),
      h.body(),
    );
    assertEquals(
      line,
      "repo-fast-failures: acme/widgets: fleet back-off released — 48 admin-only repair refusals scoped to their action, 1 repository or unknown failure (threshold 3) (acme/widgets#99)",
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("fleet backoff - a released tally with fewer than the threshold stays released at a later lookup", async () => {
  const h = statefulFleet(ADMIN_REFUSALS(48));
  assertEquals((await h.freshLookup()).released.get(REPO)?.outcome, "released");
  const releasedBody = h.body();
  const later = await h.freshLookup();
  assertEquals([...later.backedOff.keys()], []);
  assertEquals(h.body(), releasedBody, "a released tally is not rewritten");
});
