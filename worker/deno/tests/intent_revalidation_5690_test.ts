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
  type TouchingCommit,
  trustedOwnerCommentBodies,
} from "../lib/intent_revalidation.ts";

const REPO = "acme/widgets";
const HEAD = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const SHA_X = "1234567890abcdef1234567890abcdef12345678";
const SHA_Y = "fedcba0987654321fedcba0987654321fedcba09";
const CREATED = "2026-01-05T10:00:00Z";
const MANY_PATHS = Array.from(
  { length: 25 },
  (_, i) => `d/f${String(i).padStart(2, "0")}.ts`,
);

interface FakeState {
  heads: Record<string, string>;
  // branch -> path -> "sha\tsubject" lines, or lines with a commit date
  commits: Record<string, Record<string, Array<string | DatedLine>>>;
  failOn?: (args: string[]) => Error | undefined;
  /** Files on every branch; any other contents read answers 404. */
  files?: string[];
  /** Files on one branch only, by branch name. */
  branchFiles?: Record<string, string[]>;
}

interface DatedLine {
  line: string;
  date: string;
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
    const contents = ep.match(
      /^repos\/acme\/widgets\/contents\/([^?]+)\?ref=([^&]+)$/,
    );
    if (contents) {
      const path = decodeURIComponent(contents[1]!);
      const ref = decodeURIComponent(contents[2]!);
      const present = [
        ...(state.files ?? []),
        ...(state.branchFiles?.[ref] ?? []),
      ];
      return present.includes(path)
        ? Promise.resolve("file\n")
        : Promise.reject(new Error("gh: Not Found (HTTP 404)"));
    }
    if (ep.startsWith(`repos/${REPO}/commits?`)) {
      const q = new URLSearchParams(ep.split("?")[1]);
      const branch = q.get("sha") ?? "";
      const path = q.get("path") ?? "";
      const since = Date.parse(q.get("since") ?? "");
      const lines = (state.commits[branch]?.[path] ?? [])
        .map((e) => typeof e === "string" ? { line: e, date: CREATED } : e)
        .filter((e) => Date.parse(e.date) >= since)
        .map((e) => e.line);
      return Promise.resolve(lines.join("\n"));
    }
    return Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`));
  };
}

function newState(over: Partial<FakeState> = {}): FakeState {
  return {
    heads: { main: HEAD },
    commits: {},
    files: ["worker/deno/lib/a.ts", "worker/deno/lib/b.ts"],
    ...over,
  };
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

/** One full page of own-delivered commits (`(Issue #42)` title form). */
function ownLines(n: number): string[] {
  return Array.from(
    { length: n },
    (_, i) => `${String(i).padStart(40, "0")}\tPart ${i} (Issue #42)`,
  );
}

function touching(subject: string, sha = SHA_X): TouchingCommit {
  return {
    branch: "main",
    sha,
    subject,
    paths: ["INTENT.md"],
    refs: extractIssueRefs(subject),
  };
}

/** True when one trusted comment acknowledges a commit with the given subject. */
function acknowledgedBy(
  comment: string,
  subject = "Tighten intent (#5700)",
  sha = SHA_X,
): boolean {
  const res = classifyTouchingCommits(
    req({ trustedComments: [comment] }),
    [touching(subject, sha)],
  );
  return res.acknowledged.length === 1;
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
  assertEquals(r.incomplete, []);
  assert(!intentRevalidationRecordLine(r).includes("INCOMPLETE"));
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

Deno.test("3: unrelated and pre-issue commits do not block", async () => {
  const st = newState({
    commits: {
      main: {
        "docs/other.md": [`${SHA_X}\tDocs tweak`],
        "worker/deno/lib/a.ts": [{
          line: `${SHA_Y}\tOld change to a`,
          date: "2025-12-01T00:00:00Z",
        }],
      },
    },
  });
  const r = await collectIntentRevalidation(req(), makeFake(st));
  assertEquals(r.status, "clear");
  if (r.status === "unverified") throw new Error("unexpected");
  assertEquals(r.overlaps, []);
  assertEquals(r.incomplete, []);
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

Deno.test("4b: own delivery needs the (Issue #N) title form and is not a revert", () => {
  const r = req();
  const own = classifyTouchingCommits(r, [
    touching("Add thing (Issue #42) (#99)"),
  ]);
  assertEquals(own.ownDelivered.map((c) => c.subject), [
    "Add thing (Issue #42) (#99)",
  ]);
  assertEquals(own.overlaps, []);

  const revert = classifyTouchingCommits(
    r,
    [touching('Revert "Add thing (Issue #42) (#99)"')],
  );
  assertEquals(revert.ownDelivered, []);
  assertEquals(revert.overlaps.length, 1);

  const fix = classifyTouchingCommits(r, [touching("Fix regression from #42")]);
  assertEquals(fix.ownDelivered, []);
  assertEquals(fix.overlaps.length, 1);

  const prefix = classifyTouchingCommits(
    r,
    [touching("Add thing (Issue #420) (#99)")],
  );
  assertEquals(prefix.ownDelivered, []);
  assertEquals(prefix.overlaps.length, 1);
});

Deno.test("5: authorised change and own delivery proceed", async () => {
  const st = newState({
    commits: { main: { "INTENT.md": [`${SHA_X}\tTighten intent (#5700)`] } },
  });
  const gh = makeFake(st);
  const control = await collectIntentRevalidation(req(), gh);
  assertEquals(control.status, "review");

  // Comment adjusted to an authorising line (Issue #5690 line-scoped rule).
  const ok = await collectIntentRevalidation(
    req({
      trustedComments: [
        "Owner: #5700 changes the contract; this change is authorised",
      ],
    }),
    gh,
  );
  // The owner's line is handed to the agent with the commit, never a clearance:
  // the worker cannot tell which way it runs (Issue #5690 review).
  assertEquals(ok.status, "review");
  if (ok.status === "unverified") throw new Error("unexpected");
  assertEquals(ok.acknowledged.map((c) => c.sha), [SHA_X]);
  assertEquals(
    ok.acknowledged[0]!.ownerLine,
    "Owner: #5700 changes the contract; this change is authorised",
  );
  assertEquals(ok.overlaps, []);
  assertEquals(ok.incomplete, []);
  const shown = renderIntentRevalidation(ok);
  assertStringIncludes(shown, "this change is authorised");
  assert(!shown.includes("actionable as written"));

  const own = newState({
    commits: { main: { "INTENT.md": [`${SHA_Y}\tPart one (Issue #42)`] } },
  });
  const o = await collectIntentRevalidation(req(), makeFake(own));
  assertEquals(o.status, "clear");
  if (o.status === "unverified") throw new Error("unexpected");
  assertEquals(o.ownDelivered.map((c) => c.sha), [SHA_Y]);
});

Deno.test("5b: sha prefix on an authorising trusted line acknowledges", () => {
  const c = {
    branch: "main",
    sha: SHA_X,
    subject: "x",
    paths: ["INTENT.md"],
    refs: [],
  };
  const res = classifyTouchingCommits(
    req({ trustedComments: [`approved ${SHA_X.slice(0, 7).toUpperCase()}`] }),
    [c],
  );
  assertEquals(res.acknowledged, [{
    ...c,
    ownerLine: `approved ${SHA_X.slice(0, 7).toUpperCase()}`,
  }]);
  assertEquals(res.overlaps, []);

  const bare = classifyTouchingCommits(
    req({ trustedComments: [`see ${SHA_X.slice(0, 7)}`] }),
    [c],
  );
  assertEquals(bare.acknowledged, []);
  assertEquals(bare.overlaps, [c]);
});

Deno.test("5d: an authorising line naming the commit's #N acknowledges it", () => {
  assert(acknowledgedBy("#5700 supersedes the old criterion"));
});

Deno.test("5e: lines that do not authorise the commit leave it an overlap", () => {
  assertEquals(acknowledgedBy("do not undo #5700"), false);
  assertEquals(acknowledgedBy("#5700 is related"), false);
  assertEquals(acknowledgedBy("I don't approve #5700"), false);
  assertEquals(acknowledgedBy("#5700 is not approved"), false);
  // Names a ref that is not one of this commit's subject refs.
  assertEquals(acknowledgedBy("#5800 supersedes the old criterion"), false);
});

Deno.test("5f: an authorising line naming the commit's sha prefix acknowledges it", () => {
  const sha = "abc1234" + "0".repeat(33);
  assert(acknowledgedBy("approved abc1234", "Tighten intent", sha));
  assertEquals(acknowledgedBy("see abc1234", "Tighten intent", sha), false);
});

Deno.test("5g: the naming and authorising words must share one line", () => {
  assertEquals(acknowledgedBy("#5700 is related\napproved for release"), false);
  assert(acknowledgedBy("#5700 is related\nthis supersedes #5700"));
});

Deno.test("5h: an owner's supersession of the issue is not a clearance", async () => {
  const st = newState({
    commits: {
      main: {
        "worker/deno/lib/a.ts": [`${SHA_X}\tTighten parser contract (#5700)`],
      },
    },
  });
  for (
    const comment of [
      "This issue's criterion 2 is superseded by #5700 — keep the new behaviour.",
      "#5700 replaced the parser contract; keep that.",
    ]
  ) {
    const r = await collectIntentRevalidation(
      req({ trustedComments: [comment] }),
      makeFake(st),
    );
    assertEquals(r.status, "review");
    if (r.status === "unverified") throw new Error("unexpected");
    assertEquals(r.acknowledged.map((c) => c.ownerLine), [comment]);
    assertEquals(r.unaffectedPaths, []);
    const line = intentRevalidationRecordLine(r);
    assertStringIncludes(line, "Intent revalidation: review");
    assertStringIncludes(line, "1 cited by an owner");
    const shown = renderIntentRevalidation(r);
    assertStringIncludes(shown, JSON.stringify(comment));
    assertStringIncludes(shown, "cannot tell which way");
    assert(!shown.includes("actionable as written"));
    assert(!shown.includes("proceeds over"));
  }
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

Deno.test("7b: commits on the milestone branch are listed", async () => {
  const st = newState({
    heads: { main: HEAD, "milestone/milestone-1-auth": HEAD2 },
    commits: {
      main: { "worker/deno/lib/b.ts": [`${SHA_Y}\tUnrelated on main (#4000)`] },
      "milestone/milestone-1-auth": {
        "worker/deno/lib/a.ts": [`${SHA_X}\tMilestone parser change (#5700)`],
      },
    },
  });
  const r = await collectIntentRevalidation(
    req({ milestoneTitle: "Milestone 1: Auth" }),
    makeFake(st),
  );
  assertEquals(r.status, "review");
  if (r.status === "unverified") throw new Error("unexpected");
  assertEquals(
    r.overlaps.map((c) => [c.branch, c.sha]),
    [["milestone/milestone-1-auth", SHA_X]],
  );
  assertStringIncludes(
    renderIntentRevalidation(r),
    `milestone/milestone-1-auth@${SHA_X.slice(0, 12)}`,
  );
});

Deno.test("8: extractNamedPaths", () => {
  const body =
    "See worker/deno/lib/x.ts, README.md. Also https://example.com/a/b.html " +
    "e.g. foo, version 1.0.50, ../etc/passwd and /abs/path.ts and INTENT.md.";
  const { paths, unchecked } = extractNamedPaths(body);
  assertEquals(paths, ["README.md", "worker/deno/lib/x.ts"]);

  // Names without a directory are returned for the root-file check.
  assertEquals(
    extractNamedPaths(
      "see `quality.sh`, `deno.json`, Makefile, worker/deno/lib/ and prompt_builder.ts",
    ).paths,
    ["deno.json", "prompt_builder.ts", "quality.sh"],
  );
  assertEquals(unchecked, []);

  const big = extractNamedPaths(MANY_PATHS.join(" "));
  assertEquals(big.paths.length, 20);
  assertEquals(big.unchecked.length, 5);
  assertEquals([...big.paths, ...big.unchecked], [...MANY_PATHS].sort());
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

Deno.test("5c: issue body reference does not acknowledge", async () => {
  const st = newState({
    commits: { main: { "INTENT.md": [`${SHA_X}\tTighten intent (#5700)`] } },
  });
  const r = await collectIntentRevalidation(
    req({ issueBody: "Change `worker/deno/lib/a.ts`.\nRelated: #5700" }),
    makeFake(st),
  );
  assertEquals(r.status, "review");
  if (r.status === "unverified") throw new Error("unexpected");
  assertEquals(r.acknowledged, []);
  assertEquals(r.overlaps.length, 1);
});

Deno.test("10: milestone branch not created yet is not a failure", async () => {
  const st = newState();
  const gh = makeFake({
    ...st,
    failOn: (a) =>
      a[1] === `repos/${REPO}/commits/milestone%2Fmilestone-1-auth`
        ? new Error(
          "gh: No commit found for SHA: milestone/milestone-1-auth (HTTP 422)",
        )
        : undefined,
  });
  const r = await collectIntentRevalidation(
    req({ milestoneTitle: "Milestone 1: Auth" }),
    gh,
  );
  assertEquals(r.status, "clear");
  assertEquals(r.reviewed, [
    { branch: "main", sha: HEAD },
    { branch: "milestone/milestone-1-auth", sha: "not created yet" },
  ]);

  const bad = makeFake({
    ...st,
    failOn: (a) =>
      a[1] === `repos/${REPO}/commits/main`
        ? new Error("gh: Not Found (HTTP 404)")
        : undefined,
  });
  const u = await collectIntentRevalidation(req(), bad);
  assertEquals(u.status, "unverified");

  // The "not created yet" answer is only for the milestone branch.
  const defMissing = makeFake({
    ...st,
    failOn: (a) =>
      a[1] === `repos/${REPO}/commits/main`
        ? new Error("gh: No commit found for SHA: main (HTTP 422)")
        : undefined,
  });
  const d = await collectIntentRevalidation(req(), defMissing);
  assertEquals(d.status, "unverified");
});

Deno.test("10b: other milestone read failures are not treated as not created yet", async () => {
  const st = newState();
  const gh = makeFake({
    ...st,
    failOn: (a) =>
      a[1] === `repos/${REPO}/commits/milestone%2Fmilestone-1-auth`
        ? new Error("gh: Server Error (HTTP 500)")
        : undefined,
  });
  const r = await collectIntentRevalidation(
    req({ milestoneTitle: "Milestone 1: Auth" }),
    gh,
  );
  assertEquals(r.status, "unverified");
  if (r.status !== "unverified") throw new Error("unexpected");
  assert(r.reasons.some((x) => x.includes("HTTP 500")));
});

Deno.test("11: a full commits page is not a clearance", async () => {
  const full = newState({
    commits: { main: { "worker/deno/lib/a.ts": ownLines(100) } },
  });
  const r = await collectIntentRevalidation(req(), makeFake(full));
  assertEquals(r.status, "unverified");
  if (r.status !== "unverified") throw new Error("unexpected");
  assertEquals(r.reasons, [
    "more than 100 commits touched worker/deno/lib/a.ts on main; the rest were not read",
  ]);

  const almost = newState({
    commits: { main: { "worker/deno/lib/a.ts": ownLines(99) } },
  });
  const c = await collectIntentRevalidation(req(), makeFake(almost));
  assertEquals(c.status, "clear");
});

Deno.test("11b: a capped path next to an overlap is review with INCOMPLETE", async () => {
  const st = newState({
    commits: {
      main: {
        "worker/deno/lib/a.ts": ownLines(100),
        "INTENT.md": [`${SHA_Y}\tRewrite intent (#4000)`],
      },
    },
  });
  const r = await collectIntentRevalidation(req(), makeFake(st));
  assertEquals(r.status, "review");
  if (r.status === "unverified") throw new Error("unexpected");
  assertEquals(r.overlaps.map((c) => c.sha), [SHA_Y]);
  assertEquals(r.incomplete, [
    "more than 100 commits touched worker/deno/lib/a.ts on main; the rest were not read",
  ]);
  assertStringIncludes(
    intentRevalidationRecordLine(r),
    " — INCOMPLETE: more than 100 commits touched worker/deno/lib/a.ts on main; the rest were not read",
  );
  assertStringIncludes(
    renderIntentRevalidation(r),
    "NOT checked: more than 100 commits touched worker/deno/lib/a.ts on main",
  );
});

Deno.test("12: trustedOwnerCommentBodies keeps trusted, drops worker and untrusted", () => {
  const opts = {
    allowedAuthors: ["owner"],
    authorisedCommenters: [],
    workerLogin: "worker-bot",
  };
  const bodies = trustedOwnerCommentBodies([
    { author: "owner", body: "keep me" },
    { author: "worker-bot", body: "worker note" },
    { author: "stranger", body: "untrusted" },
  ], opts);
  assertEquals(bodies, ["keep me"]);
});

Deno.test("13: named files over the limit are not a clearance", async () => {
  const r = await collectIntentRevalidation(
    req({ issueBody: MANY_PATHS.join(" ") }),
    makeFake(newState({ files: MANY_PATHS })),
  );
  assertEquals(r.status, "unverified");
  if (r.status !== "unverified") throw new Error("unexpected");
  assertEquals(r.reasons, [
    "5 named files over the 20-file limit were not checked: d/f20.ts, d/f21.ts, d/f22.ts, d/f23.ts, d/f24.ts",
  ]);
  assert(!renderIntentRevalidation(r).includes("actionable as written"));
});

Deno.test("13b: over-limit files next to an overlap are review with INCOMPLETE", async () => {
  const st = newState({
    files: MANY_PATHS,
    commits: { main: { "INTENT.md": [`${SHA_Y}\tRewrite intent (#4000)`] } },
  });
  const r = await collectIntentRevalidation(
    req({ issueBody: MANY_PATHS.join(" ") }),
    makeFake(st),
  );
  assertEquals(r.status, "review");
  if (r.status === "unverified") throw new Error("unexpected");
  assertEquals(r.incomplete, [
    "5 named files over the 20-file limit were not checked: d/f20.ts, d/f21.ts, d/f22.ts, d/f23.ts, d/f24.ts",
  ]);
  assertStringIncludes(
    intentRevalidationRecordLine(r),
    " — INCOMPLETE: 5 named files over the 20-file limit were not checked: d/f20.ts",
  );
  assertStringIncludes(
    renderIntentRevalidation(r),
    "NOT checked: 5 named files over the 20-file limit",
  );
});

Deno.test("14: a root-level file the issue names is checked", async () => {
  const st = newState({
    files: ["quality.sh"],
    commits: { main: { "quality.sh": [`${SHA_X}\tRewrite the gate (#5700)`] } },
  });
  const r = await collectIntentRevalidation(
    req({ issueBody: "Change `quality.sh` to add a stage." }),
    makeFake(st),
  );
  assertEquals(r.status, "review");
  if (r.status === "unverified") throw new Error("unexpected");
  assertEquals(r.namedPaths, ["quality.sh"]);
  assertEquals(r.overlaps.map((c) => c.paths), [["quality.sh"]]);
  assert(!renderIntentRevalidation(r).includes("names no file"));

  // A root-level file no commit touched is found by the contents read.
  const quiet = await collectIntentRevalidation(
    req({ issueBody: "Change `quality.sh` to add a stage." }),
    makeFake(newState({ files: ["quality.sh"] })),
  );
  assertEquals(quiet.status, "clear");
  if (quiet.status === "unverified") throw new Error("unexpected");
  assertEquals(quiet.namedPaths, ["quality.sh"]);
  assertEquals(quiet.incomplete, []);
});

Deno.test("14b: a bare name that is not a root file is not a clearance", async () => {
  const r = await collectIntentRevalidation(
    req({ issueBody: "Change prompt_builder.ts to add a section." }),
    makeFake(newState()),
  );
  assertEquals(r.status, "unverified");
  if (r.status !== "unverified") throw new Error("unexpected");
  assertEquals(r.reasons, [
    "`prompt_builder.ts` is named without a directory and is not a file at the root of main, so it was not checked",
  ]);
  const shown = renderIntentRevalidation(r);
  assert(!shown.includes("actionable as written"));
  assert(!shown.includes("names no file"));

  // Any other contents-read failure is a read failure, not "not a root file".
  const broken = await collectIntentRevalidation(
    req({ issueBody: "Change `quality.sh`." }),
    makeFake({
      ...newState(),
      failOn: (a) =>
        a[1]!.includes("/contents/")
          ? new Error("gh: Server Error (HTTP 502)")
          : undefined,
    }),
  );
  assertEquals(broken.status, "unverified");
  if (broken.status !== "unverified") throw new Error("unexpected");
  assertEquals(broken.reasons, [
    "file quality.sh on main read failed: gh: Server Error (HTTP 502)",
  ]);
});

Deno.test("14c: a named path the worker cannot locate is not a clearance", async () => {
  // The issue names `lib/a.ts`; the only touching commit is on the real path
  // `worker/deno/lib/a.ts`, which the worker cannot match to it.
  const st = newState({
    commits: {
      main: { "worker/deno/lib/a.ts": [`${SHA_X}\tRefactor a (#5700)`] },
    },
  });
  const r = await collectIntentRevalidation(
    req({ issueBody: "Change `lib/a.ts` to add a section." }),
    makeFake(st),
  );
  assertEquals(r.status, "unverified");
  if (r.status !== "unverified") throw new Error("unexpected");
  assertEquals(r.reasons, [
    "`lib/a.ts` is not a file at that path on main and no commit since the issue was opened touched it, so it was not checked",
  ]);
  assert(!renderIntentRevalidation(r).includes("actionable as written"));

  // Next to an overlap, the unlocated path is shown as INCOMPLETE.
  st.commits.main = { "INTENT.md": [`${SHA_Y}\tRewrite intent (#4000)`] };
  const o = await collectIntentRevalidation(
    req({ issueBody: "Change `lib/a.ts` to add a section." }),
    makeFake(st),
  );
  assertEquals(o.status, "review");
  if (o.status === "unverified") throw new Error("unexpected");
  assertEquals(o.namedPaths, []);
  assertStringIncludes(
    intentRevalidationRecordLine(o),
    "INCOMPLETE: `lib/a.ts` is not a file at that path on main",
  );

  // A path deleted since the issue was opened is located by its commit.
  const del = await collectIntentRevalidation(
    req({ issueBody: "Change `lib/gone.ts`." }),
    makeFake(newState({
      commits: { main: { "lib/gone.ts": [`${SHA_X}\tRemove gone (#5800)`] } },
    })),
  );
  assertEquals(del.status, "review");
  if (del.status === "unverified") throw new Error("unexpected");
  assertEquals(del.namedPaths, ["lib/gone.ts"]);

  // On milestone work both reviewed branches are searched and named.
  const ms = await collectIntentRevalidation(
    req({
      issueBody: "Change `lib/a.ts`.",
      milestoneTitle: "Milestone 1: Auth",
    }),
    makeFake(newState({
      heads: { main: HEAD, "milestone/milestone-1-auth": HEAD2 },
    })),
  );
  assertEquals(ms.status, "unverified");
  if (ms.status !== "unverified") throw new Error("unexpected");
  assertEquals(ms.reasons, [
    "`lib/a.ts` is not a file at that path on main or milestone/milestone-1-auth and no commit since the issue was opened touched it, so it was not checked",
  ]);

  // A file present only on the milestone branch is located there.
  const onMs = await collectIntentRevalidation(
    req({
      issueBody: "Change `lib/new.ts`.",
      milestoneTitle: "Milestone 1: Auth",
    }),
    makeFake(newState({
      heads: { main: HEAD, "milestone/milestone-1-auth": HEAD2 },
      branchFiles: { "milestone/milestone-1-auth": ["lib/new.ts"] },
    })),
  );
  assertEquals(onMs.status, "clear");
  if (onMs.status === "unverified") throw new Error("unexpected");
  assertEquals(onMs.namedPaths, ["lib/new.ts"]);
});
