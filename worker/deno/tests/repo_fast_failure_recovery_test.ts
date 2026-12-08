import { assert, assertEquals } from "@std/assert";
import {
  escalateRepeatCloneCorruption,
  formatFastFailureCommentMarker,
  formatRepoFastFailureMarker,
  formatRepoFastFailureTallyBody,
  parseFastFailureCommentMarker,
} from "../lib/repo_fast_failure_issue.ts";
import {
  createFleetDiagnosticCache,
  lookupFleetDiagnosticBackOffs,
  resolveRepoFastFailurePolicy,
} from "../lib/repo_fast_failure_tracker.ts";
import { createRepoFastFailureGhStub } from "./support/repo_fast_failure_github.ts";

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

function lookup(
  comments: unknown,
  body = BODY,
  fail: boolean | string = false,
  repeatPages = false,
) {
  const warnings: string[] = [];
  const read = async (args: string[]) => {
    if (args[0] === "search") {
      return JSON.stringify([{
        number: 99,
        body,
        author: { login: "vibe-bot" },
        state: "open",
        repository: { nameWithOwner: REPO },
      }]);
    }
    if (
      args[0] === "api" &&
      args[1]?.startsWith(`repos/${REPO}/issues/99/comments?per_page=100&page=`)
    ) {
      if (typeof fail === "string") return fail;
      if (fail) throw new Error("HTTP 403: comments unavailable");
      return JSON.stringify(
        repeatPages || args[1].endsWith("&page=1") ? comments : [],
      );
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  const scan = () =>
    lookupFleetDiagnosticBackOffs({
      owners: () => ["acme"],
      ghCommandFn: read,
      cache: createFleetDiagnosticCache(),
      fleetAuthors: ["vibe-bot"],
      warn: (m) => warnings.push(m),
      nowSeconds: () => NOW,
    });
  return { scan, warnings };
}

Deno.test("fleet backoff - legacy admin tallies release independent work on restart without deleting history", async () => {
  const comments = Array.from(
    { length: 48 },
    () => event("admin_only_repair", "HTTP 404: Not Found"),
  );
  const before = structuredClone(comments);
  const h = lookup(comments);
  for (let restart = 0; restart < 2; restart++) {
    const result = await h.scan();
    assertEquals([...result.backedOff.keys()], []);
    assertEquals(result.failedOwners, []);
  }
  assertEquals(comments, before);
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
