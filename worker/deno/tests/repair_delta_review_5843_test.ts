/**
 * Repair-delta classification and stale-approval dismissal (Issue #5843).
 * Drives the public entry points: a real temp git repo for the delta read and
 * a fake gh that answers by its arguments for the dismissal.
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  assessRepairDelta,
  classifyRepairDelta,
  dismissStaleApprovalsAfterRepair,
  type RepairDeltaAssessment,
} from "../lib/repair_delta_review.ts";
import { REVIEW_MARKER } from "../lib/fleet_review_hold.ts";
import { runGitCommand } from "../lib/git_timeout.ts";

const SUMMARY = "docs/archive/pr-summaries/pr-summary-12.md";

Deno.test("classify: whitespace-only and summary-only repairs are low-risk", () => {
  assertEquals(
    classifyRepairDelta("ci", [{ path: "src/a.ts", substantive: false }]).risk,
    "low",
  );
  assertEquals(
    classifyRepairDelta("ci", [{ path: SUMMARY, substantive: true }]).risk,
    "low",
  );
  assertEquals(classifyRepairDelta("ci", []).risk, "low");
});

Deno.test("classify: look-alike summary paths are behavioural", () => {
  for (
    const path of [`${SUMMARY}.bak`, "src/pr-summary-1.md"]
  ) {
    const result = classifyRepairDelta("ci", [{ path, substantive: true }]);
    assertEquals(result.risk, "behavioural");
    assertEquals(result.files, [path]);
  }
});

Deno.test("classify: a mixed delta lists only the substantive path", () => {
  const result = classifyRepairDelta("ci", [
    { path: "src/fmt.ts", substantive: false },
    { path: SUMMARY, substantive: true },
    { path: "src/port.ts", substantive: true },
  ]);
  assertEquals(result.risk, "behavioural");
  assertEquals(result.files, ["src/port.ts"]);
  assert(result.reason.includes("src/port.ts"));
  assert(!result.reason.includes("src/fmt.ts"));
});

Deno.test("classify: reason caps the named paths and counts the rest", () => {
  const files = Array.from({ length: 13 }, (_, i) => ({
    path: `src/f${i}.ts`,
    substantive: true,
  }));
  const result = classifyRepairDelta("ci", files);
  assertEquals(result.files.length, 13);
  assert(result.reason.includes("and 3 more"));
  assert(!result.reason.includes("src/f10.ts"));
});

Deno.test("classify: a conflict repair is behavioural whatever the files", () => {
  const result = classifyRepairDelta("conflict", [
    { path: "src/a.ts", substantive: false },
  ]);
  assertEquals(result.risk, "behavioural");
  assert(result.reason.includes("conflict"));
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await runGitCommand(args, { cwd });
  if (!r.ok || r.value.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed`);
  }
  return r.value.stdout.trim();
}

async function withRepo(
  body: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "repair-delta-5843-" });
  try {
    await git(dir, "init", "-q", "-b", "main");
    await git(dir, "config", "user.email", "t@example.com");
    await git(dir, "config", "user.name", "T");
    await git(dir, "config", "commit.gpgsign", "false");
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function commitAll(dir: string, message: string): Promise<string> {
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", message);
  return await git(dir, "rev-parse", "HEAD");
}

Deno.test("assess: whitespace-only reformat is low, code change is behavioural", async () => {
  await withRepo(async (dir) => {
    await Deno.writeTextFile(`${dir}/a.ts`, "export const a = 1;\n");
    const base = await commitAll(dir, "base");
    await Deno.writeTextFile(`${dir}/a.ts`, "export  const a =  1;\n\n");
    const fmt = await commitAll(dir, "fmt");
    await Deno.writeTextFile(`${dir}/a.ts`, "export const a = 2;\n");
    const code = await commitAll(dir, "code");

    const low = await assessRepairDelta("ci", dir, base, fmt, runGitCommand);
    assertEquals(low.risk, "low");
    const high = await assessRepairDelta("ci", dir, fmt, code, runGitCommand);
    assertEquals(high.risk, "behavioural");
    assertEquals(high.files, ["a.ts"]);
  });
});

Deno.test("assess: an unknown ref fails closed with git's cause, never throws", async () => {
  await withRepo(async (dir) => {
    await Deno.writeTextFile(`${dir}/a.ts`, "x\n");
    const base = await commitAll(dir, "base");
    const result = await assessRepairDelta(
      "ci",
      dir,
      "deadbeef".repeat(5),
      base,
      runGitCommand,
    );
    assertEquals(result.risk, "behavioural");
    assertEquals(result.files, []);
    assert(
      result.reason.startsWith("the repair delta could not be read: "),
      result.reason,
    );
    assert(result.reason.includes("bad object"), result.reason);
    const dashed = await assessRepairDelta(
      "ci",
      dir,
      "--output=x",
      base,
      runGitCommand,
    );
    assertEquals(dashed.risk, "behavioural");
    assert(dashed.reason.includes("refusing the revision"), dashed.reason);
  });
});

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

interface FakeReview {
  id: number;
  state: string;
  commit_id?: string | null;
  body: string | null;
}

function fakeGh(reviews: FakeReview[], failDismissal = false) {
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args.includes("-X")) {
      return failDismissal
        ? Promise.reject(new Error("HTTP 422"))
        : Promise.resolve("{}");
    }
    if (args[1] === "repos/o/r/pulls/7") return Promise.resolve(`${HEAD}\n`);
    if (args[1] === "repos/o/r/pulls/7/reviews") {
      return Promise.resolve(JSON.stringify([reviews]));
    }
    return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
  };
  return { gh, calls };
}

const behavioural: RepairDeltaAssessment = {
  risk: "behavioural",
  reason: "the repair changed src/a.ts",
  files: ["src/a.ts"],
};

function run(gh: (a: string[]) => Promise<string>, assessment = behavioural) {
  return dismissStaleApprovalsAfterRepair({
    repo: "o/r",
    prNumber: 7,
    kind: "ci",
    assessment,
    gh,
  });
}

Deno.test("dismiss: a low-risk assessment makes no gh call", async () => {
  const { gh, calls } = fakeGh([]);
  const result = await run(gh, classifyRepairDelta("ci", []));
  assertEquals(result, { dismissed: [], kept: [] });
  assertEquals(calls.length, 0);
});

Deno.test("dismiss: only a stale fleet approval is dismissed", async () => {
  const marker = `_${REVIEW_MARKER}._`;
  const { gh, calls } = fakeGh([
    { id: 1, state: "APPROVED", commit_id: OLD, body: marker },
    { id: 2, state: "APPROVED", commit_id: HEAD, body: marker },
    { id: 3, state: "APPROVED", commit_id: OLD, body: "LGTM from a human" },
    { id: 4, state: "CHANGES_REQUESTED", commit_id: OLD, body: marker },
  ]);
  const result = await run(gh);
  assertEquals(result, { dismissed: [1], kept: [2] });
  const puts = calls.filter((c) => c.includes("-X"));
  assertEquals(puts.length, 1);
  assert(puts[0]!.includes("repos/o/r/pulls/7/reviews/1/dismissals"));
  const message = puts[0]!.find((a) => a.startsWith("message="))!;
  assert(message.includes("Issue #5843"));
  assert(message.length < 1000);
});

Deno.test("dismiss: a review missing commit_id throws naming the field", async () => {
  const { gh } = fakeGh([
    { id: 1, state: "APPROVED", body: `_${REVIEW_MARKER}._` },
  ]);
  await assertRejects(() => run(gh), Error, "commit_id");
});

Deno.test("dismiss: a null commit_id is stale and dismissed as an earlier commit", async () => {
  const { gh, calls } = fakeGh([
    { id: 1, state: "APPROVED", commit_id: null, body: `_${REVIEW_MARKER}._` },
  ]);
  const result = await run(gh);
  assertEquals(result, { dismissed: [1], kept: [] });
  const put = calls.find((c) => c.includes("-X"))!;
  const message = put.find((a) => a.startsWith("message="))!;
  assert(message.includes("an earlier commit"), message);
});

Deno.test("dismiss: a null body on a non-marker review is ignored", async () => {
  const { gh, calls } = fakeGh([
    { id: 1, state: "COMMENTED", commit_id: OLD, body: null },
  ]);
  const result = await run(gh);
  assertEquals(result, { dismissed: [], kept: [] });
  assertEquals(calls.filter((c) => c.includes("-X")).length, 0);
});

Deno.test("dismiss: a gh failure on the dismissal propagates", async () => {
  const { gh } = fakeGh(
    [{ id: 1, state: "APPROVED", commit_id: OLD, body: `_${REVIEW_MARKER}._` }],
    true,
  );
  await assertRejects(() => run(gh), Error, "HTTP 422");
});

Deno.test("dismiss: refuses an invalid repo or PR number", async () => {
  const { gh } = fakeGh([]);
  await assertRejects(
    () =>
      dismissStaleApprovalsAfterRepair({
        repo: "o/r; rm",
        prNumber: 7,
        kind: "ci",
        assessment: behavioural,
        gh,
      }),
    Error,
    "Invalid repository",
  );
  await assertRejects(
    () =>
      dismissStaleApprovalsAfterRepair({
        repo: "o/r",
        prNumber: 0,
        kind: "ci",
        assessment: behavioural,
        gh,
      }),
    Error,
    "Invalid PR number",
  );
});

Deno.test("dismiss: a head that is not a commit id throws", async () => {
  const gh = (_args: string[]): Promise<string> => Promise.resolve("oops\n");
  await assertRejects(() => run(gh), Error, "is not a commit id");
});

Deno.test("dismiss: a human approval quoting the marker in prose is not dismissed", async () => {
  const { gh, calls } = fakeGh([
    {
      id: 1,
      state: "APPROVED",
      commit_id: OLD,
      body: `Fine. Reviewed like _${REVIEW_MARKER}._ does, by hand.`,
    },
  ]);
  const result = await run(gh);
  assertEquals(result, { dismissed: [], kept: [] });
  assertEquals(calls.filter((c) => c.includes("-X")).length, 0);
});

Deno.test("classify: a review-fix repair is delta-based like a CI repair", () => {
  const whitespace = [{ path: "src/a.ts", substantive: false }];
  const code = [{ path: "src/a.ts", substantive: true }];
  assertEquals(classifyRepairDelta("review", whitespace).risk, "low");
  assertEquals(classifyRepairDelta("review", code).risk, "behavioural");
  assertEquals(
    classifyRepairDelta("review", whitespace),
    classifyRepairDelta("ci", whitespace),
  );
  assertEquals(
    classifyRepairDelta("review", code),
    classifyRepairDelta("ci", code),
  );
});

Deno.test("dismiss: a review-kind dismissal message says review-fix", async () => {
  const { gh, calls } = fakeGh([
    { id: 1, state: "APPROVED", commit_id: OLD, body: `_${REVIEW_MARKER}._` },
  ]);
  await dismissStaleApprovalsAfterRepair({
    repo: "o/r",
    prNumber: 7,
    kind: "review",
    assessment: behavioural,
    gh,
  });
  const put = calls.find((c) => c.includes("-X"))!;
  const message = put.find((a) => a.startsWith("message="))!;
  assert(message.includes("A review-fix repair changed"), message);
});
