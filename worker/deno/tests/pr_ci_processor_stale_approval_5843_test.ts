/**
 * After a pushed CI fix the processor dismisses the fleet reviewer's stale
 * approval when the fix changed behaviour, and still re-arms auto-merge when
 * that dismissal fails (Issue #5843).
 */
import { assert, assertEquals } from "@std/assert";
import { type CiFixInput, processCiFailure } from "../lib/pr_ci_processor.ts";
import type { CiProcessorDeps } from "../lib/pr_ci_processor.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import type {
  ClaudeDeps,
  GitDeps,
  PrDeps,
} from "../lib/issue_worker_wiring.ts";
import { REVIEW_MARKER } from "../lib/fleet_review_hold.ts";
import type { Logger } from "../types.ts";
import { openPrGh } from "./support/pr_live_state_stub.ts";

const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;
const BEFORE = "1".repeat(40);
const HEAD = "2".repeat(40);

function input(): CiFixInput {
  return {
    repo: "org/repo",
    prNumber: 42,
    branchName: "issue-42-fix-bug",
    checkRunId: "67890",
    checkName: "CI / test",
    encodedAnnotations: btoa(JSON.stringify([])),
  };
}

interface Harness {
  deps: CiProcessorDeps;
  ghCalls: string[][];
  errors: string[];
  autoMergeCalls: () => number;
}

function harness(tmpDir: string, options: {
  /** `git diff` answers: the changed paths, and the substantive ones. */
  changed: string[];
  substantive: string[];
  failDismissal?: boolean;
  beforeSha?: string | undefined;
}): Harness {
  const ghCalls: string[][] = [];
  const errors: string[] = [];
  let autoMerge = 0;
  const logger: Logger = {
    info: () => {},
    warn: (message) => {
      errors.push(message);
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
          id: 77,
          state: "APPROVED",
          commit_id: BEFORE,
          body: `_${REVIEW_MARKER}._`,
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
          value: { output: "Fixed CI", exitCode: 0, timedOut: false },
        })) as unknown as ClaudeDeps["runClaudeWithRetry"],
    },
    github: { runGhCommand: gh },
    pr: {
      enableAutoMerge: (() => {
        autoMerge++;
        return Promise.resolve();
      }) as unknown as PrDeps["enableAutoMerge"],
    },
    git: {
      ...("beforeSha" in options
        ? {
          captureBranchHead: (() =>
            options.beforeSha === undefined
              ? Promise.resolve({ ok: false, error: new Error("no head") })
              : Promise.resolve({
                ok: true,
                value: options.beforeSha,
              })) as unknown as GitDeps["captureBranchHead"],
        }
        : {
          captureBranchHead: (() =>
            Promise.resolve({
              ok: true,
              value: BEFORE,
            })) as unknown as GitDeps["captureBranchHead"],
        }),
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
      stateDir: `${tmpDir}/.ci_check_state`,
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
    } as CiProcessorDeps,
    ghCalls,
    errors,
    autoMergeCalls: () => autoMerge,
  };
}

/** Runs a test body with a real, writable work directory. */
async function withWorkDir(body: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "ci-stale-5843-" });
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const puts = (calls: string[][]) => calls.filter((c) => c.includes("-X"));

Deno.test("a pushed behavioural CI fix dismisses the stale fleet approval", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, {
      changed: ["src/a.ts"],
      substantive: ["src/a.ts"],
    });
    const result = await processCiFailure(input(), h.deps);
    assertEquals(result.ok, true);
    const calls = puts(h.ghCalls);
    assertEquals(calls.length, 1);
    assert(calls[0]!.includes("repos/org/repo/pulls/42/reviews/77/dismissals"));
    assertEquals(h.autoMergeCalls(), 1);
  }));

Deno.test("a pushed whitespace-only CI fix keeps the approval and makes no review calls", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, { changed: ["src/a.ts"], substantive: [] });
    await processCiFailure(input(), h.deps);
    assertEquals(puts(h.ghCalls).length, 0);
    assertEquals(h.ghCalls.some((c) => c[1]?.endsWith("/reviews")), false);
  }));

Deno.test("an uncaptured pre-repair head fails closed to a dismissal", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, {
      changed: [],
      substantive: [],
      beforeSha: undefined,
    });
    await processCiFailure(input(), h.deps);
    assertEquals(puts(h.ghCalls).length, 1);
  }));

Deno.test("a failed dismissal is logged as a warning and auto-merge is still re-armed", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, {
      changed: ["src/a.ts"],
      substantive: ["src/a.ts"],
      failDismissal: true,
    });
    const result = await processCiFailure(input(), h.deps);
    assertEquals(result.ok, true);
    assert(
      h.errors.some((m) =>
        m.startsWith("Could not dismiss stale fleet approvals") &&
        m.includes("the approval stands")
      ),
      JSON.stringify(h.errors),
    );
    assertEquals(h.autoMergeCalls(), 1);
  }));
