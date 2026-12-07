import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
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

const REPO = "acme/widgets";
const NOW = 1_800_000_000;
const POLICY = resolveRepoFastFailurePolicy();
const BODY = `${formatRepoFastFailureMarker(REPO)}\n\n**Backed off** at ${
  new Date(NOW * 1000).toISOString()
}: 3 fast failures across the fleet in the last 24 h (threshold 3). Every host now skips ${REPO} until this issue is closed.\n\n${
  formatRepoFastFailureTallyBody(REPO, POLICY)
}`;

function event(phase: string | undefined, reason: string, author = "vibe-bot") {
  const marker = formatFastFailureCommentMarker({
    host: "host-a",
    at: new Date((NOW - 10) * 1000).toISOString(),
    issue: `${REPO}#7`,
  });
  return {
    body: `${marker}\n${phase ? `${phase} after 12s: ` : ""}${reason}`,
    user: { login: author },
    created_at: new Date((NOW - 10) * 1000).toISOString(),
  };
}

function lookup(comments: unknown[], body = BODY, fail = false) {
  const calls: string[][] = [];
  const warnings: string[] = [];
  const read = async (args: string[]) => {
    calls.push(args);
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
      args[1] === `repos/${REPO}/issues/99/comments?per_page=100&page=1`
    ) {
      if (fail) throw new Error("HTTP 403: comments unavailable");
      return JSON.stringify(comments);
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
  return { scan, calls, warnings };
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
  assertEquals(
    h.calls.filter((args) => args[0] !== "search" && args[0] !== "api"),
    [],
  );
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
  assertStringIncludes(h.calls[0]!.join(" "), "--owner acme");
});
