/**
 * After a pushed review fix the worker dismisses the fleet reviewer's stale
 * approval when the fix changed anything but the PR summary file, and carries
 * on when that dismissal fails. A transient failure (for example "HTTP 502") is
 * retried with back-off first, so the approval still ends DISMISSED (Issue
 * #5843).
 */
import { assert, assertEquals } from "@std/assert";
import {
  type PrFeedbackInput,
  type PrFeedbackProcessorDeps,
  processPrFeedback,
} from "../lib/pr_feedback_processor.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import type { ClaudeDeps, GitDeps } from "../lib/issue_worker_wiring.ts";
import { REVIEW_MARKER } from "../lib/fleet_review_hold.ts";
import type { Logger } from "../types.ts";
import { openPrGh } from "./support/pr_live_state_stub.ts";

const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;
const BEFORE = "1".repeat(40);
const HEAD = "2".repeat(40);
const FLEET_REVIEW_ID = 77;
const HUMAN_REVIEW_ID = 88;
const SUMMARY_PATH = "docs/archive/pr-summaries/pr-summary-42.md";

function input(): PrFeedbackInput {
  return {
    repo: "org/repo",
    prNumber: 42,
    branchName: "issue-42-fix-bug",
    commentType: "review",
    commentId: "999",
    commentBody: "Please handle the empty list case",
  };
}

/** A review the fake `gh` holds; a valid dismissal flips its `state`. */
interface FakeReview {
  id: number;
  state: string;
  commit_id: string;
  body: string;
}

/** A dismissal the fake accepted: the review it named and its message. */
interface Dismissal {
  id: number;
  message: string;
}

/**
 * Reads a write's argv as a dismissal, or names what is wrong with it. A
 * dismissal is `api -X PUT repos/org/repo/pulls/42/reviews/<id>/dismissals
 * -f event=DISMISS -f message=<non-empty text>`.
 */
function readDismissal(args: string[]): Dismissal {
  if (args[0] !== "api" || args[1] !== "-X" || args[2] !== "PUT") {
    throw new Error(
      `expected "api -X PUT", got "${args.slice(0, 3).join(" ")}"`,
    );
  }
  const path = /^repos\/org\/repo\/pulls\/42\/reviews\/(\d+)\/dismissals$/
    .exec(args[3] ?? "");
  if (path === null) {
    throw new Error(`expected a dismissal path, got "${args[3] ?? ""}"`);
  }
  const rest = args.slice(4);
  const fields: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] !== "-f" || rest[i + 1] === undefined) {
      throw new Error(`expected "-f <field>" at "${rest[i] ?? ""}"`);
    }
    fields.push(rest[i + 1]!);
  }
  if (fields.length !== 2) {
    throw new Error(
      `expected exactly event and message fields, got ${fields.length}`,
    );
  }
  if (!fields.includes("event=DISMISS")) {
    throw new Error(`expected event=DISMISS, got "${fields.join(" ")}"`);
  }
  const message = fields.find((f) => f.startsWith("message="))
    ?.slice("message=".length) ?? "";
  if (message.trim() === "") {
    throw new Error("the dismissal carries no non-empty message");
  }
  return { id: Number(path[1]), message };
}

interface Harness {
  deps: PrFeedbackProcessorDeps;
  ghCalls: string[][];
  warnings: string[];
  /** The PR's reviews as the fake holds them now. */
  reviews: FakeReview[];
  /** Dismissals the fake accepted, in order. */
  dismissals: Dismissal[];
  /** Malformed writes the fake refused, each naming what was wrong. */
  faults: string[];
}

function harness(tmpDir: string, options: {
  /** The paths `git diff` reports as changed. */
  changed: string[];
  /** Every dismissal PUT fails with a permanent "HTTP 422" (never retried). */
  failDismissal?: boolean;
  /** The first `times` dismissal PUTs fail with `message`, then the fake accepts. */
  failFirstPuts?: { message: string; times: number };
}): Harness {
  const ghCalls: string[][] = [];
  const warnings: string[] = [];
  const reviews: FakeReview[] = [
    {
      id: FLEET_REVIEW_ID,
      state: "APPROVED",
      commit_id: BEFORE,
      body: `_${REVIEW_MARKER}._`,
    },
    {
      id: HUMAN_REVIEW_ID,
      state: "APPROVED",
      commit_id: BEFORE,
      body: "LGTM",
    },
  ];
  const dismissals: Dismissal[] = [];
  const faults: string[] = [];
  let putsSeen = 0;
  const logger: Logger = {
    info: () => {},
    warn: (message) => {
      warnings.push(message);
    },
    error: () => {},
    debug: () => {},
    security: () => {},
    skipReason: () => {},
    timing: () => {},
    scanSummary: () => {},
    workerSummary: () => {},
  };
  const gh = openPrGh((args) => {
    ghCalls.push(args);
    if (args.includes("-X")) {
      let dismissal: Dismissal;
      try {
        dismissal = readDismissal(args);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        faults.push(message);
        return Promise.reject(new Error(message));
      }
      const review = reviews.find((r) => r.id === dismissal.id);
      if (review === undefined) {
        return Promise.reject(new Error(`no review ${dismissal.id}`));
      }
      putsSeen++;
      if (options.failDismissal) {
        return Promise.reject(new Error("HTTP 422"));
      }
      if (
        options.failFirstPuts !== undefined &&
        putsSeen <= options.failFirstPuts.times
      ) {
        return Promise.reject(new Error(options.failFirstPuts.message));
      }
      review.state = "DISMISSED";
      dismissals.push(dismissal);
      return Promise.resolve("{}");
    }
    if (args[0] === "api" && args[1] === "repos/org/repo/pulls/42") {
      return Promise.resolve(`${HEAD}\n`);
    }
    if (args[0] === "api" && args[1] === "repos/org/repo/pulls/42/reviews") {
      return Promise.resolve(JSON.stringify([reviews.map((r) => ({ ...r }))]));
    }
    return Promise.resolve("");
  });
  const deps = createMockDeps({
    claude: {
      runClaudeWithRetry: (() =>
        Promise.resolve({
          ok: true,
          value: {
            output: "Fixed the review comment",
            exitCode: 0,
            timedOut: false,
          },
        })) as unknown as ClaudeDeps["runClaudeWithRetry"],
    },
    github: { runGhCommand: gh },
    git: {
      captureBranchHead: (() =>
        Promise.resolve({
          ok: true,
          value: BEFORE,
        })) as unknown as GitDeps["captureBranchHead"],
      commitAndPushPending: (() =>
        Promise.resolve({
          ok: true,
          value: {
            committedNewChanges: false,
            commitsPushed: 1,
            finalUnpushedCount: 0,
          },
        })) as unknown as GitDeps["commitAndPushPending"],
      runGitCommand: ((args: string[]) => {
        const nul = (items: string[]) => items.map((i) => `${i}\0`).join("");
        if (args[0] === "rev-parse") {
          return Promise.resolve({
            ok: true,
            value: { code: 0, stdout: `${HEAD}\n`, stderr: "" },
          });
        }
        if (args[0] === "diff" && args.includes("--name-only")) {
          return Promise.resolve({
            ok: true,
            value: { code: 0, stdout: nul(options.changed), stderr: "" },
          });
        }
        return Promise.resolve({
          ok: true,
          value: { code: 0, stdout: "", stderr: "" },
        });
      }) as unknown as GitDeps["runGitCommand"],
    },
  });
  return {
    deps: {
      promptsDir: PROMPTS_DIR,
      logger,
      deps,
      workDir: tmpDir,
      workRoot: tmpDir,
      verifyPushFn: () =>
        Promise.resolve({
          landed: true,
          localSha: "f".repeat(40),
          remoteSha: "f".repeat(40),
          reason: "verified in test",
        }),
      syncPrBodyFn: () =>
        Promise.resolve({
          ok: true,
          value: { status: "updated", issueNumber: 42 },
        }),
    } as PrFeedbackProcessorDeps,
    ghCalls,
    warnings,
    reviews,
    dismissals,
    faults,
  };
}

/** Runs a test body with a real, writable work directory. */
async function withWorkDir(body: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "feedback-stale-5843-" });
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const reviewCalls = (calls: string[][]) =>
  calls.filter((c) => c.some((a) => a.includes("/pulls/42/reviews")));
/** Each review as `id:state`, so a test asserts the final states at once. */
const states = (reviews: FakeReview[]) =>
  reviews.map((r) => `${r.id}:${r.state}`);

Deno.test("a pushed behavioural review fix dismisses the stale fleet approval", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, { changed: ["src/a.ts"] });
    const result = await processPrFeedback(input(), h.deps);
    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(result.value.changesPushed, true);

    assertEquals(h.faults, []);
    assertEquals(
      states(h.reviews),
      [`${FLEET_REVIEW_ID}:DISMISSED`, `${HUMAN_REVIEW_ID}:APPROVED`],
      "only the fleet approval is dismissed; the human approval stands",
    );
    assertEquals(h.dismissals.map((d) => d.id), [FLEET_REVIEW_ID]);
    assert(
      h.dismissals[0]!.message.includes("review-fix repair"),
      h.dismissals[0]!.message,
    );
  }));

Deno.test("a pushed review fix that changes only the PR summary file keeps the approval and makes no review calls", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, { changed: [SUMMARY_PATH] });
    const result = await processPrFeedback(input(), h.deps);
    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(result.value.changesPushed, true);
    assertEquals(h.dismissals.length, 0);
    assertEquals(reviewCalls(h.ghCalls).length, 0);
    assertEquals(
      states(h.reviews),
      [`${FLEET_REVIEW_ID}:APPROVED`, `${HUMAN_REVIEW_ID}:APPROVED`],
    );
  }));

Deno.test("a transient dismissal failure is retried and the stale approval ends DISMISSED", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, {
      changed: ["src/a.ts"],
      failFirstPuts: { message: "HTTP 502", times: 1 },
    });
    const result = await processPrFeedback(input(), h.deps);
    assertEquals(result.ok, true);
    assertEquals(h.faults, []);
    assertEquals(h.ghCalls.filter((c) => c.includes("-X")).length, 2);
    assertEquals(
      states(h.reviews),
      [`${FLEET_REVIEW_ID}:DISMISSED`, `${HUMAN_REVIEW_ID}:APPROVED`],
    );
    assertEquals(
      h.warnings.filter((m) => m.startsWith("Could not dismiss stale")),
      [],
    );
  }));

Deno.test("a permanently failed dismissal (HTTP 422, not retried) is logged as a warning and the run carries on", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, {
      changed: ["src/a.ts"],
      failDismissal: true,
    });
    const result = await processPrFeedback(input(), h.deps);
    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(result.value.changesPushed, true);
    assertEquals(result.value.processed, true);
    assertEquals(h.faults, []);
    // A permanent failure is not retried: exactly one dismissal PUT.
    assertEquals(
      h.ghCalls.filter((c) => c.some((a) => a.endsWith("/dismissals")))
        .length,
      1,
    );
    assertEquals(
      states(h.reviews),
      [`${FLEET_REVIEW_ID}:APPROVED`, `${HUMAN_REVIEW_ID}:APPROVED`],
    );
    assert(
      h.warnings.some((m) =>
        m.startsWith("Could not dismiss stale fleet approvals") &&
        m.includes("review-fix repair") &&
        m.includes("the approval stands")
      ),
      JSON.stringify(h.warnings),
    );
  }));
