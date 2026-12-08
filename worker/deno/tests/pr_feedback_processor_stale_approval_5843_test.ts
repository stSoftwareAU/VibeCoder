/**
 * After a pushed review fix the worker dismisses the fleet reviewer's stale
 * approval when the fix changed behaviour, and carries on when that dismissal
 * fails (Issue #5843).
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

interface Harness {
  deps: PrFeedbackProcessorDeps;
  ghCalls: string[][];
  warnings: string[];
}

function harness(tmpDir: string, options: {
  /** `git diff` answers: the changed paths, and the substantive ones. */
  changed: string[];
  substantive: string[];
  failDismissal?: boolean;
}): Harness {
  const ghCalls: string[][] = [];
  const warnings: string[] = [];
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
      return options.failDismissal
        ? Promise.reject(new Error("HTTP 422"))
        : Promise.resolve("{}");
    }
    if (args[0] === "api" && args[1] === "repos/org/repo/pulls/42") {
      return Promise.resolve(`${HEAD}\n`);
    }
    if (args[0] === "api" && args[1] === "repos/org/repo/pulls/42/reviews") {
      return Promise.resolve(JSON.stringify([[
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
      ]]));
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
        if (args[0] === "diff" && args.includes("--name-only")) {
          return Promise.resolve({
            ok: true,
            value: { code: 0, stdout: nul(options.changed), stderr: "" },
          });
        }
        if (args[0] === "diff" && args.includes("--numstat")) {
          return Promise.resolve({
            ok: true,
            value: {
              code: 0,
              stdout: nul(options.substantive.map((p) => `1\t1\t${p}`)),
              stderr: "",
            },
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

const dismissals = (calls: string[][]) =>
  calls.filter((c) => c.some((a) => a.endsWith("/dismissals")));
const reviewCalls = (calls: string[][]) =>
  calls.filter((c) => c.some((a) => a.includes("/pulls/42/reviews")));

Deno.test("a pushed behavioural review fix dismisses the stale fleet approval", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, {
      changed: ["src/a.ts"],
      substantive: ["src/a.ts"],
    });
    const result = await processPrFeedback(input(), h.deps);
    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(result.value.changesPushed, true);

    const calls = dismissals(h.ghCalls);
    assertEquals(calls.length, 1);
    assert(
      calls[0]!.includes(
        `repos/org/repo/pulls/42/reviews/${FLEET_REVIEW_ID}/dismissals`,
      ),
      JSON.stringify(calls[0]),
    );
    assertEquals(
      h.ghCalls.some((c) =>
        c.some((a) => a.includes(`/reviews/${HUMAN_REVIEW_ID}`))
      ),
      false,
      "the human approval must not be dismissed",
    );
    const message = calls[0]!.find((a) => a.startsWith("message="));
    assert(message?.includes("review-fix"), String(message));
  }));

Deno.test("a pushed whitespace-only review fix keeps the approval and makes no review calls", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, { changed: ["src/a.ts"], substantive: [] });
    const result = await processPrFeedback(input(), h.deps);
    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(result.value.changesPushed, true);
    assertEquals(dismissals(h.ghCalls).length, 0);
    assertEquals(reviewCalls(h.ghCalls).length, 0);
  }));

Deno.test("a failed dismissal is logged as a warning and the run carries on", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, {
      changed: ["src/a.ts"],
      substantive: ["src/a.ts"],
      failDismissal: true,
    });
    const result = await processPrFeedback(input(), h.deps);
    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(result.value.changesPushed, true);
    assertEquals(result.value.processed, true);
    assert(
      h.warnings.some((m) =>
        m.startsWith("Could not dismiss stale fleet approvals") &&
        m.includes("review-fix repair") &&
        m.includes("the approval stands")
      ),
      JSON.stringify(h.warnings),
    );
  }));
