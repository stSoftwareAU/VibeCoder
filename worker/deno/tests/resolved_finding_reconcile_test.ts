/**
 * Tests for lib/resolved_finding_reconcile.ts — closes audit findings a later
 * scan no longer reports (Issue #6567).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  reconcileResolvedFindings,
  type ReconcileResolvedFindingsOptions,
} from "../lib/resolved_finding_reconcile.ts";

const FLEET = "vibe-coder-bot";
const REPO = "owner/repo";
const PREFIX = "gha-audit-";
const ID = "gha-audit-unpinned-ci";
const OTHER_ID = "gha-audit-permissions-ci";

const marker = (id: string) => `<!-- finding-id: ${id} -->`;
const reconciled = (id: string) =>
  `<!-- vibe-finding-reconciled id="${id}" -->`;

/** The tail of the comment the module writes when it closes an issue. */
const closedByUs = (id: string) =>
  `Closed.\n\n${reconciled(id)}\n<!-- vibe-agent-authored -->`;

interface FakeIssue {
  number: number;
  body: string;
  author?: string;
  comments?: { author: string; body: string }[];
  state?: "open" | "closed";
}

/** A stateful `gh` that knows list, view and close; anything else throws. */
function fakeGh(
  issues: FakeIssue[],
  faults: { list?: string; view?: number[]; close?: number[] } = {},
) {
  const closes: { number: number; comment: string }[] = [];
  const calls: string[][] = [];
  const find = (n: string) => {
    const issue = issues.find((i) => i.number === Number(n));
    if (!issue) throw new Error(`no issue ${n}`);
    return issue;
  };
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    const [group, verb, num] = args;
    if (group === "issue" && verb === "list") {
      if (faults.list !== undefined) return Promise.resolve(faults.list);
      return Promise.resolve(JSON.stringify(
        issues.filter((i) => i.state !== "closed").map((i) => ({
          number: i.number,
          body: i.body,
          author: { login: i.author ?? FLEET },
        })),
      ));
    }
    if (group === "issue" && verb === "view") {
      if (faults.view?.includes(Number(num))) {
        return Promise.reject(new Error("HTTP 502 on view"));
      }
      return Promise.resolve(JSON.stringify({
        comments: (find(num!).comments ?? []).map((c) => ({
          author: { login: c.author },
          body: c.body,
        })),
      }));
    }
    if (group === "issue" && verb === "close") {
      if (faults.close?.includes(Number(num))) {
        return Promise.reject(new Error("HTTP 403 on close"));
      }
      const issue = find(num!);
      const comment = args[args.indexOf("--comment") + 1]!;
      issue.state = "closed";
      (issue.comments ??= []).push({ author: FLEET, body: comment });
      closes.push({ number: issue.number, comment });
      return Promise.resolve("");
    }
    return Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`));
  };
  return { gh, closes, calls };
}

function run(
  gh: (args: string[]) => Promise<string>,
  extra: Partial<ReconcileResolvedFindingsOptions> = {},
) {
  const logs: string[] = [];
  const result = reconcileResolvedFindings({
    repo: REPO,
    idPrefix: PREFIX,
    currentIds: new Set<string>(),
    isUnjudged: () => false,
    fleetAuthors: [FLEET],
    ghCommandFn: gh,
    log: (m) => logs.push(m),
    ...extra,
  });
  return { result, logs };
}

const issue = (number: number, id = ID): FakeIssue => ({
  number,
  body: `${marker(id)}\n\nDetails.`,
});

Deno.test("reconcile - closes a resolved finding with the explanatory comment", async () => {
  const fake = fakeGh([issue(7)]);
  const result = await run(fake.gh).result;

  assertEquals(result, { closed: [7], failures: [], openIds: [] });
  const { comment } = fake.closes[0]!;
  assertStringIncludes(comment, "re-read the default branch");
  assertStringIncludes(comment, "no longer reports");
  assertStringIncludes(comment, "reopen");
  assertStringIncludes(comment, reconciled(ID));
  assertEquals(
    comment.split("\n").at(-1),
    "<!-- vibe-agent-authored -->",
  );
  const close = fake.calls.find((c) => c[1] === "close")!;
  assertEquals(close.slice(0, 5), ["issue", "close", "7", "--repo", REPO]);
  assert(!fake.calls.some((c) => c.some((a) => a.includes("label"))));
});

Deno.test("reconcile - keeps reported, unjudged and other-prefix findings", async () => {
  const fake = fakeGh([
    issue(1),
    issue(2, OTHER_ID),
    issue(3, "supply-chain-x"),
  ]);
  const result = await run(fake.gh, {
    currentIds: new Set([ID]),
    isUnjudged: (id) => id === OTHER_ID,
  }).result;

  assertEquals(result, {
    closed: [],
    failures: [],
    openIds: [OTHER_ID, ID].sort(),
  });
  assertEquals(fake.closes, []);
});

Deno.test("reconcile - an outsider's planted marker stays open", async () => {
  const fake = fakeGh([{ ...issue(4), author: "mallory" }]);
  const result = await run(fake.gh).result;

  assertEquals(result.closed, []);
  assertEquals(fake.closes, []);
});

Deno.test("reconcile - an unresolvable fleet closes nothing", async () => {
  const fake = fakeGh([issue(4)]);
  const { result, logs } = run(fake.gh, { fleetAuthors: [] });

  assertEquals((await result).closed, []);
  assertEquals(fake.closes, []);
  assert(logs.some((l) => l.includes("no issue is closed")));
});

Deno.test("reconcile - a marker that does not start the body never counts", async () => {
  const fake = fakeGh([
    { number: 1, body: `Quoting:\n\n${marker(ID)}` },
    { number: 2, body: `\`${marker(ID)}\`` },
    { number: 3, body: `Prose ${marker(ID)}` },
  ]);
  const result = await run(fake.gh).result;

  assertEquals(result, { closed: [], failures: [], openIds: [] });
  assertEquals(fake.closes, []);
});

Deno.test("reconcile - a merged ticket waits for every id to resolve", async () => {
  const body = `${marker(ID)}\n\nAlso:\n${marker(OTHER_ID)}`;
  for (
    const extra of [
      { currentIds: new Set([OTHER_ID]) },
      { isUnjudged: (id: string) => id === OTHER_ID },
    ]
  ) {
    const fake = fakeGh([{ number: 5, body }]);
    assertEquals((await run(fake.gh, extra).result).closed, []);
  }

  const fake = fakeGh([{ number: 5, body }]);
  assertEquals((await run(fake.gh).result).closed, [5]);
});

Deno.test("reconcile - a reopened, previously reconciled issue is left alone", async () => {
  const fake = fakeGh([{
    ...issue(8),
    // As GitHub may return it: CRLF endings and a trailing newline.
    comments: [{
      author: FLEET,
      body: `${closedByUs(ID)}\n`.replaceAll("\n", "\r\n"),
    }],
  }]);
  const { result, logs } = run(fake.gh);

  assertEquals(await result, { closed: [], failures: [], openIds: [ID] });
  assertEquals(fake.closes, []);
  assert(logs.some((l) => l.includes("#8") && l.includes("reopened")));
});

Deno.test("reconcile - an outsider's reconcile marker does not stop the close", async () => {
  const fake = fakeGh([{
    ...issue(8),
    comments: [{ author: "mallory", body: closedByUs(ID) }],
  }]);

  assertEquals((await run(fake.gh).result).closed, [8]);
});

Deno.test("reconcile - a quoted reconcile marker is not a close of ours", async () => {
  for (
    const body of [
      `The audit writes ${reconciled(ID)} when it closes an issue.`,
      `\`${reconciled(ID)}\``,
      `${closedByUs(ID)}\n\nThat was the comment; reopening.`,
    ]
  ) {
    const fake = fakeGh([{
      ...issue(8),
      comments: [{ author: FLEET, body }],
    }]);
    assertEquals((await run(fake.gh).result).closed, [8], body);
  }
});

Deno.test("reconcile - the comment it wrote is recognised after a reopen", async () => {
  const fake = fakeGh([issue(6)]);
  assertEquals((await run(fake.gh).result).closed, [6]);
  const reopened = fakeGh([{
    ...issue(6),
    comments: [{ author: FLEET, body: fake.closes[0]!.comment }],
  }]);
  assertEquals((await run(reopened.gh).result).closed, []);
});

Deno.test("reconcile - a failed list throws with the cause", async () => {
  const cause = new Error("HTTP 500");
  const error = await assertRejects(
    () => run(() => Promise.reject(cause)).result,
    Error,
    "HTTP 500",
  );
  assertEquals(error.cause, cause);
});

Deno.test("reconcile - a malformed list throws", async () => {
  for (const list of ["not json", "{}", "[null]", '[{"number":1}]']) {
    const fake = fakeGh([], { list });
    await assertRejects(() => run(fake.gh).result, Error, "open issues");
  }
});

Deno.test("reconcile - read and close failures are reported, others still handled", async () => {
  const fake = fakeGh([issue(3), issue(1), issue(2)], {
    view: [1],
    close: [2],
  });
  const result = await run(fake.gh).result;

  assertEquals(result.closed, [3]);
  assertEquals(result.failures.map((f) => f.number), [1, 2]);
  assertStringIncludes(result.failures[0]!.reason, "HTTP 502 on view");
  assertStringIncludes(result.failures[1]!.reason, "HTTP 403 on close");
  assertEquals(fake.closes.map((c) => c.number), [3]);
});

Deno.test("reconcile - a malformed comment read is a failure, not a close", async () => {
  const fake = fakeGh([issue(1)]);
  const result = await run((args) =>
    args[1] === "view" ? Promise.resolve("{}") : fake.gh(args)
  ).result;

  assertEquals(result.closed, []);
  assertEquals(result.failures.map((f) => f.number), [1]);
  assertEquals(fake.closes, []);
});

Deno.test("reconcile - closes in issue-number order and a second run writes nothing", async () => {
  const fake = fakeGh([issue(9), issue(2)]);
  assertEquals((await run(fake.gh).result).closed, [2, 9]);

  assertEquals(await run(fake.gh).result, {
    closed: [],
    failures: [],
    openIds: [],
  });
  assertEquals(fake.closes.length, 2);
});

Deno.test("reconcile - openIds lists the ids of open fleet findings only", async () => {
  const third = "gha-audit-third-ci";
  const fake = fakeGh([
    // A merged ticket that stays open: both ids, each once.
    { number: 1, body: `${marker(ID)}\n${marker(OTHER_ID)}\n${marker("x-y")}` },
    issue(2, ID),
    // Closed by this run.
    issue(3, third),
    // An outsider's planted marker never appears.
    { ...issue(4, "gha-audit-planted"), author: "mallory" },
    { number: 5, body: `Quoting ${marker("gha-audit-quoted")}` },
  ]);
  const result = await run(fake.gh, { currentIds: new Set([ID]) }).result;

  assertEquals(result.closed, [3]);
  assertEquals(result.openIds, [OTHER_ID, ID].sort());
});

Deno.test("reconcile - an empty id prefix is refused before any call", async () => {
  const fake = fakeGh([issue(1)]);
  await assertRejects(
    () => run(fake.gh, { idPrefix: "" }).result,
    Error,
    "idPrefix",
  );
  assertEquals(fake.calls, []);
});

const unmarked = (count: number): FakeIssue[] =>
  Array.from(
    { length: count },
    (_, i) => ({ number: i + 100, body: "Other." }),
  );

Deno.test("reconcile - a full list may be incomplete: it throws and closes nothing", async () => {
  const fake = fakeGh([issue(1), ...unmarked(999)]);

  await assertRejects(
    () => run(fake.gh).result,
    Error,
    `Could not list open issues in ${REPO}: 1000 or more open issues, ` +
      "so the list may be incomplete",
  );
  assertEquals(fake.closes, []);
});

Deno.test("reconcile - a list just under the limit is still reconciled", async () => {
  const fake = fakeGh([issue(1), ...unmarked(998)]);

  assertEquals((await run(fake.gh).result).closed, [1]);
});
