import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "@std/assert";
import {
  buildPromotionRecordBody,
  classifyReadyFailure,
  decidePromotion,
  markPromotionDone,
  nextRetryAfter,
  parsePromotionRecord,
  type PromotionRecord,
  promotionTelemetry,
  readLatestPromotionRecord,
  recordFailedPromotion,
} from "../lib/ready_promotion_record.ts";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const NOW = new Date("2026-01-01T00:00:00.000Z");
const FLEET = ["vibe-bot"];

function rec(over: Partial<PromotionRecord> = {}): PromotionRecord {
  return {
    prNumber: 7,
    head: HEAD_A,
    status: "pending",
    attempts: 1,
    since: "2026-01-01T00:00:00.000Z",
    nextAfter: "2026-01-01T00:30:00.000Z",
    cause: "rate-limit",
    ...over,
  };
}

interface FakeComment {
  id: number;
  login: string;
  body: string;
}

function fakeGh(opts: {
  comments?: FakeComment[];
  headSha?: string | Error;
  listError?: boolean;
} = {}) {
  const comments = opts.comments ?? [];
  const calls: string[][] = [];
  let nextId = 1000;
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    const joined = args.join(" ");
    if (args.includes("PATCH")) {
      const id = Number(/comments\/(\d+)/.exec(joined)![1]);
      const c = comments.find((x) => x.id === id)!;
      c.body = (args[args.indexOf("-f") + 1] ?? "").slice("body=".length);
      return Promise.resolve("");
    }
    if (args.includes("POST")) {
      const body = (args[args.indexOf("-f") + 1] ?? "").slice("body=".length);
      comments.push({ id: nextId++, login: "vibe-bot", body });
      return Promise.resolve("");
    }
    if (joined.includes("/comments?per_page=100")) {
      if (opts.listError) return Promise.reject(new Error("boom"));
      return Promise.resolve(comments.map((c) => JSON.stringify(c)).join("\n"));
    }
    if (joined.includes("/pulls/")) {
      if (opts.headSha instanceof Error) return Promise.reject(opts.headSha);
      return Promise.resolve((opts.headSha ?? "") + "\n");
    }
    return Promise.reject(new Error("unexpected gh call: " + joined));
  };
  return { gh, comments, calls };
}

Deno.test("classifyReadyFailure - observed primary rate-limit line", () => {
  const r = classifyReadyFailure(
    "GraphQL: API rate limit already exceeded for user ID 283951956.",
  );
  assertEquals(r.cause, "rate-limit");
  assertStringIncludes(r.causeLine, "API rate limit already exceeded");
});

Deno.test("classifyReadyFailure - auth, network, other, empty", () => {
  assertEquals(classifyReadyFailure("HTTP 401: Bad credentials").cause, "auth");
  assertEquals(
    classifyReadyFailure("HTTP 403: Resource not accessible by integration")
      .cause,
    "auth",
  );
  assertEquals(
    classifyReadyFailure("dial tcp: Could not resolve host: api.github.com")
      .cause,
    "network",
  );
  assertEquals(
    classifyReadyFailure("read: connection reset by peer").cause,
    "network",
  );
  assertEquals(classifyReadyFailure("something odd").cause, "other");
  assertEquals(classifyReadyFailure(""), {
    cause: "other",
    causeLine: "(no error text)",
  });
});

Deno.test("classifyReadyFailure - picks the cause line under an advice line", () => {
  const r = classifyReadyFailure(
    "Try again later or check status\nPost https://api.github.com: connection refused\n",
  );
  assertEquals(r.cause, "network");
  assertEquals(r.causeLine, "Post https://api.github.com: connection refused");
});

Deno.test("classifyReadyFailure - redacts tokens and strips markup", () => {
  const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
  const r = classifyReadyFailure(`timeout using ${token} \`x\` <!-- y -->`);
  assertEquals(r.cause, "network");
  assertEquals(r.causeLine.includes(token), false);
  assertEquals(/[`<>]/.test(r.causeLine), false);
  assertEquals(classifyReadyFailure("x".repeat(500)).causeLine.length, 200);
});

Deno.test("nextRetryAfter - backoff literals and cap", () => {
  assertEquals(nextRetryAfter(1, NOW), "2026-01-01T00:30:00.000Z");
  assertEquals(nextRetryAfter(2, NOW), "2026-01-01T01:00:00.000Z");
  assertEquals(nextRetryAfter(5, NOW), "2026-01-01T06:00:00.000Z");
  assertEquals(nextRetryAfter(6, NOW), "2026-01-01T06:00:00.000Z");
});

Deno.test("build then parse round-trips and marker is the first line", () => {
  const body = buildPromotionRecordBody(rec(), "API rate limit", 42);
  assertEquals(
    body.split("\n")[0],
    `<!-- vibe-ready-promotion pr="7" head="${HEAD_A}" status="pending" attempts="1" since="2026-01-01T00:00:00.000Z" next-after="2026-01-01T00:30:00.000Z" cause="rate-limit" -->`,
  );
  assertStringIncludes(body, "## Ready-for-review promotion pending");
  assertStringIncludes(body, "Attempts: 1 of 6.");
  assertEquals(parsePromotionRecord(body), rec());
  const ex = buildPromotionRecordBody(
    rec({ status: "exhausted", attempts: 6 }),
    "x",
    42,
  );
  assertStringIncludes(ex, "promotion stopped");
  assertStringIncludes(ex, "issue #42");
});

Deno.test("buildPromotionRecordBody - failedStep names the step, not gh pr ready", () => {
  const plain = buildPromotionRecordBody(rec(), "HTTP 502", 42);
  assertStringIncludes(plain, "`gh pr ready` failed");
  const stepped = buildPromotionRecordBody(
    rec(),
    "HTTP 502",
    42,
    "the review-decision read before `gh pr ready`",
  );
  assertStringIncludes(stepped, "the last ready attempt failed at");
  assertStringIncludes(stepped, "review-decision read");
  assertFalse(stepped.includes("`gh pr ready` failed"));
  assertEquals(stepped.split("\n")[0], plain.split("\n")[0]);
});

Deno.test("parsePromotionRecord - rejects non-first-line and malformed", () => {
  const marker = buildPromotionRecordBody(rec(), "c", null).split("\n")[0] ??
    "";
  assertEquals(parsePromotionRecord(`intro\n${marker}`), null);
  assertEquals(parsePromotionRecord("`" + marker + "`"), null);
  assertEquals(
    parsePromotionRecord(marker.replace(HEAD_A, "A".repeat(40))),
    null,
  );
  assertEquals(
    parsePromotionRecord(marker.replace(HEAD_A, "a".repeat(39))),
    null,
  );
  assertEquals(parsePromotionRecord(marker.replace("pending", "weird")), null);
  assertEquals(
    parsePromotionRecord(marker.replace("2026-01-01T00:30:00.000Z", "nope")),
    null,
  );
  assertEquals(parsePromotionRecord(`  \n${marker}`)?.prNumber, 7);
});

Deno.test("parsePromotionRecord - hostile input returns null quickly", () => {
  const prefix = '<!-- vibe-ready-promotion pr="';
  assertEquals(parsePromotionRecord(prefix + '"'.repeat(50_000) + "x"), null);
  assertEquals(parsePromotionRecord(prefix + " ".repeat(50_000) + "x"), null);
});

Deno.test("decidePromotion - every action", () => {
  const at = (s: string) => new Date(s);
  assertEquals(
    decidePromotion(rec({ status: "promoted" }), HEAD_A, NOW),
    { action: "done" },
  );
  assertEquals(
    decidePromotion(rec({ status: "exhausted" }), HEAD_A, NOW),
    { action: "exhausted" },
  );
  assertEquals(
    decidePromotion(rec({ attempts: 6 }), HEAD_A, NOW),
    { action: "exhausted" },
  );
  assertEquals(decidePromotion(rec(), HEAD_B, NOW), {
    action: "stale-head",
    recordHead: HEAD_A,
    liveHead: HEAD_B,
  });
  assertEquals(decidePromotion(rec(), HEAD_A, at("2026-01-01T00:10:00Z")), {
    action: "wait",
    until: "2026-01-01T00:30:00.000Z",
  });
  assertEquals(decidePromotion(rec(), HEAD_A, at("2026-01-01T00:30:00Z")), {
    action: "promote",
  });
});

Deno.test("readLatestPromotionRecord - fleet authors only, highest id", async () => {
  const body = (r: PromotionRecord) => buildPromotionRecordBody(r, "c", null);
  const { gh } = fakeGh({
    comments: [
      { id: 1, login: "vibe-bot", body: body(rec({ attempts: 1 })) },
      { id: 3, login: "mallory", body: body(rec({ attempts: 4 })) },
      { id: 2, login: "vibe-bot", body: body(rec({ attempts: 2 })) },
      { id: 4, login: "vibe-bot", body: "unrelated" },
      { id: 5, login: "vibe-bot", body: body(rec({ prNumber: 99 })) },
    ],
  });
  const r = await readLatestPromotionRecord({
    repo: "o/r",
    prNumber: 7,
    gh,
    fleetAuthors: FLEET,
  });
  assertEquals(r === "unreadable" || r === null ? r : r.commentId, 2);
});

Deno.test("readLatestPromotionRecord - none is null, failures are unreadable", async () => {
  const args = { repo: "o/r", prNumber: 7, fleetAuthors: FLEET };
  assertEquals(
    await readLatestPromotionRecord({ ...args, gh: fakeGh().gh }),
    null,
  );
  assertEquals(
    await readLatestPromotionRecord({
      ...args,
      gh: fakeGh({ listError: true }).gh,
    }),
    "unreadable",
  );
  assertEquals(
    await readLatestPromotionRecord({
      ...args,
      gh: () => Promise.resolve("{not json"),
    }),
    "unreadable",
  );
});

Deno.test("recordFailedPromotion - create, increment, fresh on new head, exhaust", async () => {
  const f = fakeGh();
  const base = {
    repo: "o/r",
    prNumber: 7,
    errorText: "API rate limit already exceeded",
    issueNumber: 42,
    gh: f.gh,
    fleetAuthors: FLEET,
  };
  const first = await recordFailedPromotion({
    ...base,
    head: HEAD_A,
    now: NOW,
  });
  assertEquals(first.ok && first.record.attempts, 1);
  assertEquals(f.comments.length, 1);
  const later = new Date("2026-01-01T01:00:00.000Z");
  const second = await recordFailedPromotion({
    ...base,
    head: HEAD_A,
    now: later,
  });
  assertEquals(second.ok && second.record.attempts, 2);
  assertEquals(second.ok && second.record.since, "2026-01-01T00:00:00.000Z");
  assertEquals(
    second.ok && second.record.nextAfter,
    "2026-01-01T02:00:00.000Z",
  );
  assertEquals(f.comments.length, 1);
  const fresh = await recordFailedPromotion({
    ...base,
    head: HEAD_B,
    now: later,
  });
  assertEquals(fresh.ok && fresh.record.attempts, 1);
  assertEquals(fresh.ok && fresh.record.since, "2026-01-01T01:00:00.000Z");
  assertEquals(f.comments.length, 2);
  let last = fresh;
  for (let i = 0; i < 5; i++) {
    last = await recordFailedPromotion({ ...base, head: HEAD_B, now: later });
  }
  assertEquals(last.ok && last.record.attempts, 6);
  assertEquals(last.ok && last.record.status, "exhausted");
});

Deno.test("recordFailedPromotion - reads head over REST when null", async () => {
  const f = fakeGh({ headSha: HEAD_A });
  const r = await recordFailedPromotion({
    repo: "o/r",
    prNumber: 7,
    head: null,
    errorText: "",
    issueNumber: null,
    gh: f.gh,
    fleetAuthors: FLEET,
    now: NOW,
  });
  assertEquals(r.ok && r.record.head, HEAD_A);
});

Deno.test("recordFailedPromotion - fails closed", async () => {
  const base = {
    repo: "o/r",
    prNumber: 7,
    errorText: "x",
    issueNumber: null,
    fleetAuthors: FLEET,
    now: NOW,
  };
  const noHead = await recordFailedPromotion({
    ...base,
    head: null,
    gh: fakeGh({ headSha: new Error("nope") }).gh,
  });
  assertEquals(noHead.ok, false);
  const badHead = await recordFailedPromotion({
    ...base,
    head: "short",
    gh: fakeGh({ headSha: "zzz" }).gh,
  });
  assertEquals(badHead.ok, false);
  const unreadable = await recordFailedPromotion({
    ...base,
    head: HEAD_A,
    gh: fakeGh({ listError: true }).gh,
  });
  assertEquals(unreadable.ok, false);
});

Deno.test("markPromotionDone - writes a promoted body", async () => {
  const f = fakeGh({
    comments: [{
      id: 5,
      login: "vibe-bot",
      body: buildPromotionRecordBody(rec(), "c", null),
    }],
  });
  const r = await markPromotionDone({
    repo: "o/r",
    commentId: 5,
    record: rec(),
    gh: f.gh,
  });
  assertEquals(r, { ok: true });
  assertEquals(
    parsePromotionRecord(f.comments[0]?.body ?? "")?.status,
    "promoted",
  );
  const promotedBody = f.comments[0]?.body ?? "";
  assertFalse(promotedBody.includes("still a draft"));
  assert(promotedBody.includes(HEAD_A));
  const bad = await markPromotionDone({
    repo: "o/r",
    commentId: 5,
    record: rec(),
    gh: () => Promise.reject(new Error("down")),
  });
  assertEquals(bad, { ok: false, error: "down" });
});

Deno.test("promotionTelemetry - shape", () => {
  const t = promotionTelemetry(
    rec(),
    new Date("2026-01-01T03:00:00.000Z"),
    "retry",
  );
  assertEquals(t.module, "draft_promotion");
  assertEquals(t.action, "ready_retry");
  assertEquals(t.result, "failed");
  assertEquals(t.reason, "PR #7 ready promotion pending (rate-limit)");
  assertEquals(t.details.ageHours, 3);
  assertEquals(
    promotionTelemetry(rec({ status: "promoted" }), NOW, "none").result,
    "ok",
  );
});

Deno.test("recordFailedPromotion - an exhausted record on the same head starts a new bounded cycle", async () => {
  const original = "2026-01-01T00:00:00.000Z";
  const f = fakeGh({
    comments: [{
      id: 5,
      login: "vibe-bot",
      body: buildPromotionRecordBody(
        rec({ status: "exhausted", attempts: 6, since: original }),
        "x",
        null,
      ),
    }],
  });
  const r = await recordFailedPromotion({
    repo: "o/r",
    prNumber: 7,
    head: HEAD_A,
    errorText: "API rate limit exceeded",
    issueNumber: null,
    gh: f.gh,
    fleetAuthors: FLEET,
    now: NOW,
  });
  assert(r.ok);
  assertEquals(f.comments.length, 1);
  const stored = parsePromotionRecord(f.comments[0]!.body);
  assert(stored !== null);
  assertEquals(stored.attempts, 1);
  assertEquals(stored.status, "pending");
  assertEquals(stored.since, original);
});
