// Tests for approved-issue intent revalidation (Issue #5690).
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  classifyTouchingCommits,
  collectIntentRevalidation,
  extractIssueRefs,
  extractNamedPaths,
  fetchIntentRevalidation,
  type GhRunner,
  intentRevalidationRecordLine,
  renderIntentRevalidation,
  type RevalidationRequest,
} from "../lib/intent_revalidation.ts";

const REPO = "acme/widgets";
const HEAD = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const SHA_X = "1234567890abcdef1234567890abcdef12345678";
const SHA_Y = "fedcba0987654321fedcba0987654321fedcba09";
const CREATED = "2026-01-05T10:00:00Z";

interface FakeState {
  heads: Record<string, string>;
  // branch -> path -> "sha\tsubject" lines
  commits: Record<string, Record<string, string[]>>;
  failOn?: (args: string[]) => Error | undefined;
  askedPaths: string[];
}

function makeFake(state: FakeState): GhRunner {
  return (args) => {
    const failure = state.failOn?.(args);
    if (failure) return Promise.reject(failure);
    const ep = args[1] ?? "";
    if (ep === `repos/${REPO}/issues/42`) {
      return Promise.resolve(`${CREATED}\n`);
    }
    if (ep === `repos/${REPO}`) return Promise.resolve("main\n");
    const headMatch = ep.match(/^repos\/acme\/widgets\/commits\/([^?]+)$/);
    if (headMatch) {
      const sha = state.heads[decodeURIComponent(headMatch[1]!)];
      return sha
        ? Promise.resolve(sha + "\n")
        : Promise.reject(new Error("no such branch"));
    }
    if (ep.startsWith(`repos/${REPO}/commits?`)) {
      const q = new URLSearchParams(ep.split("?")[1]);
      const branch = q.get("sha") ?? "";
      const path = q.get("path") ?? "";
      assertEquals(q.get("since"), CREATED);
      state.askedPaths.push(path);
      return Promise.resolve((state.commits[branch]?.[path] ?? []).join("\n"));
    }
    return Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`));
  };
}

function newState(over: Partial<FakeState> = {}): FakeState {
  return { heads: { main: HEAD }, commits: {}, askedPaths: [], ...over };
}

function req(over: Partial<RevalidationRequest> = {}): RevalidationRequest {
  return {
    repo: REPO,
    issueNumber: 42,
    issueBody: "Change `worker/deno/lib/a.ts` please.",
    trustedComments: [],
    ...over,
  };
}

Deno.test("1: newer INTENT.md commit despite clean merge => review", async () => {
  const st = newState({
    commits: { main: { "INTENT.md": [`${SHA_X}\tRewrite intent (#4000)`] } },
  });
  const r = await collectIntentRevalidation(req(), makeFake(st));
  assertEquals(r.status, "review");
  if (r.status === "unverified") throw new Error("unexpected");
  assertEquals(r.overlaps.length, 1);
  assertEquals(r.overlaps[0]!.sha, SHA_X);
  assertEquals(r.overlaps[0]!.paths, ["INTENT.md"]);
  const out = renderIntentRevalidation(r);
  assertStringIncludes(out, SHA_X.slice(0, 12));
  assertStringIncludes(out, "INTENT.md");
});

Deno.test("2: partially superseded issue keeps independent work", async () => {
  const st = newState({
    commits: { main: { "worker/deno/lib/a.ts": [`${SHA_X}\tRefactor a`] } },
  });
  const r = await collectIntentRevalidation(
    req({ issueBody: "Edit worker/deno/lib/a.ts and worker/deno/lib/b.ts." }),
    makeFake(st),
  );
  assertEquals(r.status, "review");
  if (r.status === "unverified") throw new Error("unexpected");
  assertEquals(r.overlaps[0]!.paths, ["worker/deno/lib/a.ts"]);
  assertEquals(r.unaffectedPaths, ["worker/deno/lib/b.ts"]);
  const out = renderIntentRevalidation(r);
  assertStringIncludes(out, "worker/deno/lib/b.ts");
});

Deno.test("3: unrelated commit does not block; named paths were queried", async () => {
  const st = newState({
    commits: { main: { "docs/other.md": [`${SHA_X}\tDocs tweak`] } },
  });
  const r = await collectIntentRevalidation(req(), makeFake(st));
  assertEquals(r.status, "clear");
  if (r.status === "unverified") throw new Error("unexpected");
  assertEquals(r.overlaps, []);
  assert(st.askedPaths.includes("worker/deno/lib/a.ts"));
  assert(st.askedPaths.includes("INTENT.md"));
  assert(!st.askedPaths.includes("docs/other.md"));
});

Deno.test("4: resumed work revalidates, no cached clearance", async () => {
  const st = newState();
  const gh = makeFake(st);
  const first = await collectIntentRevalidation(req(), gh);
  assertEquals(first.status, "clear");
  st.heads.main = HEAD2;
  st.commits.main = { "worker/deno/lib/a.ts": [`${SHA_Y}\tChange a`] };
  const second = await collectIntentRevalidation(req(), gh);
  assertEquals(second.status, "review");
  assertEquals(second.reviewed, [{ branch: "main", sha: HEAD2 }]);
});

Deno.test("5: authorised change and own delivery proceed", async () => {
  const st = newState({
    commits: { main: { "INTENT.md": [`${SHA_X}\tTighten intent (#5700)`] } },
  });
  const gh = makeFake(st);
  const control = await collectIntentRevalidation(req(), gh);
  assertEquals(control.status, "review");

  const ok = await collectIntentRevalidation(
    req({ trustedComments: ["Owner: #5700 changes the contract; go ahead"] }),
    gh,
  );
  assertEquals(ok.status, "clear");
  if (ok.status === "unverified") throw new Error("unexpected");
  assertEquals(ok.acknowledged.map((c) => c.sha), [SHA_X]);
  assertEquals(ok.overlaps, []);

  const own = newState({
    commits: { main: { "INTENT.md": [`${SHA_Y}\tPart one (Issue #42)`] } },
  });
  const o = await collectIntentRevalidation(req(), makeFake(own));
  assertEquals(o.status, "clear");
  if (o.status === "unverified") throw new Error("unexpected");
  assertEquals(o.ownDelivered.map((c) => c.sha), [SHA_Y]);
});

Deno.test("5b: sha prefix in a trusted comment acknowledges", () => {
  const c = {
    branch: "main",
    sha: SHA_X,
    subject: "x",
    paths: ["INTENT.md"],
    refs: [],
  };
  const res = classifyTouchingCommits(
    req({ trustedComments: [`see ${SHA_X.slice(0, 7).toUpperCase()}`] }),
    [c],
  );
  assertEquals(res.acknowledged, [c]);
  assertEquals(res.overlaps, []);
});

Deno.test("6: unreadable evidence is not green", async () => {
  const st = newState();
  const gh = makeFake({
    ...st,
    failOn: (a) =>
      a[1]!.includes("/commits?")
        ? new Error("gh: Not Found (HTTP 404)\nsecond line")
        : undefined,
  });
  const r = await collectIntentRevalidation(req(), gh);
  assertEquals(r.status, "unverified");
  if (r.status !== "unverified") throw new Error("unexpected");
  assert(r.reasons.some((x) => x.includes("HTTP 404")));
  assert(!r.reasons.some((x) => x.includes("second line")));
  assertStringIncludes(intentRevalidationRecordLine(r), "NOT verified");
  assert(!renderIntentRevalidation(r).includes("actionable as written"));

  const gh2 = makeFake({
    ...st,
    failOn: (a) =>
      a[1] === `repos/${REPO}/issues/42` ? new Error("boom") : undefined,
  });
  const r2 = await collectIntentRevalidation(req(), gh2);
  assertEquals(r2.status, "unverified");
  assertEquals(r2.since, null);
});

Deno.test("7: milestone branch is reviewed too", async () => {
  const st = newState({
    heads: { main: HEAD, "milestone/milestone-1-auth": HEAD2 },
  });
  const r = await collectIntentRevalidation(
    req({ milestoneTitle: "Milestone 1: Auth" }),
    makeFake(st),
  );
  assertEquals(r.status, "clear");
  assertEquals(r.reviewed, [
    { branch: "main", sha: HEAD },
    { branch: "milestone/milestone-1-auth", sha: HEAD2 },
  ]);
});

Deno.test("8: extractNamedPaths", () => {
  const body =
    "See worker/deno/lib/x.ts, README.md. Also https://example.com/a/b.html " +
    "e.g. foo, version 1.0.50, ../etc/passwd and /abs/path.ts and INTENT.md.";
  const { paths, unchecked } = extractNamedPaths(body);
  assertEquals(paths, ["README.md", "worker/deno/lib/x.ts"]);
  assertEquals(unchecked, []);

  const many = Array.from(
    { length: 25 },
    (_, i) => `d/f${String(i).padStart(2, "0")}.ts`,
  );
  const big = extractNamedPaths(many.join(" "));
  assertEquals(big.paths.length, 20);
  assertEquals(big.unchecked.length, 5);
  assertEquals([...big.paths, ...big.unchecked], [...many].sort());
});

Deno.test("8b: hostile input returns a correct result", () => {
  const hostile = "a/".repeat(50_000) + "!" + "#1".repeat(25_000) +
    " real/file.ts";
  const { paths } = extractNamedPaths(hostile);
  assertEquals(paths, ["real/file.ts"]);
  const refs = extractIssueRefs("#" + "9".repeat(50_000) + " #7 x#8 &#9 #7 #3");
  assertEquals(refs, [3, 7]);
});

Deno.test("8c: long dot run before a slash does not stall", () => {
  const body = ".".repeat(50_000) + "/ worker/deno/lib/ok.ts";
  assertEquals(extractNamedPaths(body), {
    paths: ["worker/deno/lib/ok.ts"],
    unchecked: [],
  });
});

Deno.test("9: fetchIntentRevalidation logs and returns render", async () => {
  const calls: Array<[string, string, Record<string, unknown> | undefined]> =
    [];
  const logger = {
    info: (m: string, c?: Record<string, unknown>) =>
      calls.push(["info", m, c]),
    warn: (m: string, c?: Record<string, unknown>) =>
      calls.push(["warn", m, c]),
  };
  const clear = await fetchIntentRevalidation(req(), {
    gh: makeFake(newState()),
    logger,
  });
  assertEquals(calls[0]![0], "info");
  assertStringIncludes(calls[0]![1], "Intent revalidation: clear");
  assertEquals(calls[0]![2], { repo: REPO, issueNumber: 42 });
  assertStringIncludes(clear, "actionable as written");

  calls.length = 0;
  const bad = await fetchIntentRevalidation(req(), {
    gh: () => Promise.reject(new Error("down")),
    logger,
  });
  assertEquals(calls[0]![0], "warn");
  assertStringIncludes(calls[0]![1], "Intent revalidation: unverified");
  assertStringIncludes(bad, "NOT verified");
});
