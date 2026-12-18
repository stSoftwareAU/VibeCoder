/**
 * Completion writes a ready-promotion record before a failed `gh pr ready`
 * returns its failure (Issue #5996).
 *
 * The record is a fleet-authored PR comment (REST) carrying the exact PR, head
 * and classified error, so the orphaned-draft sweep can retry a promotion that
 * the draft-continuation hold marker would otherwise block for good.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { recoverAndFinaliseExistingPr } from "../lib/phases/completion_phase.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";
import { AutoMergeResult } from "../lib/pr_auto_merge.ts";
import { parsePromotionRecord } from "../lib/ready_promotion_record.ts";

const REPO = "org/repo";
const PR = 27;
const PR_URL = `https://github.com/${REPO}/pull/${PR}`;
const BRANCH = "issue-11-draft-continuation";
const BODY = "## Summary\n\nPart of #11.\n";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const RATE_LIMIT =
  "GraphQL: API rate limit already exceeded for user ID 283951956.";

function makeContext(): IssueContext {
  return {
    repo: REPO,
    issueNumber: 11,
    issueTitle: "Draft continuation",
    issueBody: "",
    issueLabels: [],
    issueComments: "",
    githubUser: "testworker",
    config: buildDefaultWorkerConfig(),
  };
}

function makeState(): PhaseState {
  return {
    branchName: BRANCH,
    baseBranch: "main",
    defaultBranch: "main",
    repoPath: "/tmp/mock-repo",
    clarityStatus: "not_assessed",
    claudeOutput: "",
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
  };
}

interface StoredComment {
  id: number;
  login: string;
  body: string;
}

/** A `gh` fake answering by argv; the comment store is shared across runs. */
function ghFake(opts: {
  store: StoredComment[];
  readyFails: boolean;
  postFails?: boolean;
}) {
  const calls: string[][] = [];
  let ready = false;
  let nextId = 1000;
  const runGhCommand = (args: string[]): Promise<string> => {
    calls.push([...args]);
    if (args[0] === "pr" && args[1] === "view") {
      if (args.includes("state,headRefName,isDraft")) {
        return Promise.resolve(
          JSON.stringify({ state: "OPEN", headRefName: BRANCH, isDraft: true }),
        );
      }
      return Promise.resolve(
        JSON.stringify({ headRefOid: SHA, isDraft: true }),
      );
    }
    if (args[0] === "pr" && args[1] === "ready") {
      if (opts.readyFails) return Promise.reject(new Error(RATE_LIMIT));
      ready = true;
      return Promise.resolve("");
    }
    if (args[0] === "api") {
      const path = args.find((a) => a.startsWith("repos/")) ?? "";
      if (path.includes("/check-runs")) {
        return Promise.resolve(
          JSON.stringify(ready ? [{ id: 2, conclusion: null }] : []),
        );
      }
      if (args.includes("--paginate")) {
        return Promise.resolve(
          opts.store.map((c) => JSON.stringify(c)).join("\n"),
        );
      }
      const body = (args.find((a) => a.startsWith("body=")) ?? "").slice(5);
      if (
        args.includes("POST") && path === `repos/${REPO}/issues/${PR}/comments`
      ) {
        if (opts.postFails) {
          return Promise.reject(new Error("HTTP 403 forbidden"));
        }
        opts.store.push({ id: nextId++, login: "testworker", body });
        return Promise.resolve("");
      }
      if (args.includes("PATCH")) {
        const id = Number(path.split("/").pop());
        const found = opts.store.find((c) => c.id === id);
        if (found) found.body = body;
        return Promise.resolve("");
      }
    }
    return Promise.resolve("");
  };
  return { runGhCommand, calls };
}

function makeDeps(gh: ReturnType<typeof ghFake>) {
  const armed: number[] = [];
  const errors: string[] = [];
  const deps = createMockDeps({
    logger: {
      info: () => {},
      warn: () => {},
      error: (message: string) => {
        errors.push(message);
      },
    },
    github: {
      runGhCommand: gh.runGhCommand,
      createClient: () =>
        ({ postComment: () => Promise.resolve(undefined) }) as never,
    },
    pr: {
      finalisePr: (options: { prNumber: number }) => {
        armed.push(options.prNumber);
        return Promise.resolve({
          ok: true,
          value: { result: AutoMergeResult.Enabled, message: "armed" },
        });
      },
    },
  });
  return { deps, armed, errors };
}

const recover = (deps: ReturnType<typeof createMockDeps>) =>
  recoverAndFinaliseExistingPr(
    PR_URL,
    makeContext(),
    makeState(),
    BODY,
    deps,
    {},
  );

const isArming = (c: string[]) => c.includes("--auto");

Deno.test(
  "Issue #5996 - a failed gh pr ready writes one promotion record before the failure returns",
  async () => {
    const store: StoredComment[] = [];
    const gh = ghFake({ store, readyFails: true });
    const { deps, armed } = makeDeps(gh);

    const result = await recover(deps);

    assert(result.status === "failure");
    assertEquals(result.category, "interrupted");
    assertStringIncludes(result.reason, `#${PR}`);
    assertStringIncludes(result.reason, "rate-limit");
    assertStringIncludes(result.reason, "promotion record");
    assertEquals(store.length, 1, "the record is stored by the time we return");
    const record = parsePromotionRecord(store[0]!.body.split("\n")[0]!);
    assert(record !== null);
    assertEquals(record.prNumber, PR);
    assertEquals(record.head, SHA);
    assertEquals(record.status, "pending");
    assertEquals(record.attempts, 1);
    assertEquals(record.cause, "rate-limit");
    assertStringIncludes(store[0]!.body, "API rate limit already exceeded");
    assertEquals(gh.calls.filter(isArming).length, 0, "no merge --auto");
    assertEquals(armed, [], "auto-merge is not armed");
  },
);

Deno.test(
  "Issue #5996 - a second failed run on the same head updates the record to attempts 2",
  async () => {
    const store: StoredComment[] = [];
    const first = makeDeps(ghFake({ store, readyFails: true }));
    await recover(first.deps);
    assertEquals(store.length, 1);
    const commentId = store[0]!.id;

    const gh = ghFake({ store, readyFails: true });
    const { deps } = makeDeps(gh);
    const result = await recover(deps);

    assert(result.status === "failure");
    assertEquals(store.length, 1, "exactly one stored record comment");
    assertEquals(store[0]!.id, commentId);
    const record = parsePromotionRecord(store[0]!.body.split("\n")[0]!);
    assert(record !== null);
    assertEquals(record.attempts, 2);
    assertEquals(record.head, SHA);
  },
);

Deno.test(
  "Issue #5996 - when the record cannot be written the reason says so and nothing is armed",
  async () => {
    const store: StoredComment[] = [];
    const gh = ghFake({ store, readyFails: true, postFails: true });
    const { deps, armed, errors } = makeDeps(gh);

    const result = await recover(deps);

    assert(result.status === "failure");
    assertEquals(result.category, "interrupted");
    assertStringIncludes(
      result.reason,
      "the promotion record could not be written",
    );
    assertStringIncludes(result.reason, "only the next run retries it");
    assertEquals(store.length, 0);
    assertEquals(armed, []);
    assertEquals(gh.calls.filter(isArming).length, 0);
    assert(
      errors.some((e) => e.includes(`PR #${PR}`)),
      "the failed record write is logged as an error",
    );
  },
);

Deno.test(
  "Issue #5996 - control: a successful ready writes no promotion record",
  async () => {
    const store: StoredComment[] = [];
    const gh = ghFake({ store, readyFails: false });
    const { deps, armed } = makeDeps(gh);

    const result = await recover(deps);

    assertEquals(result, { status: "continue" });
    assertEquals(store.length, 0);
    assertEquals(armed, [PR]);
  },
);

Deno.test(
  "Issue #5996 - a successful ready after a failed one marks the record promoted",
  async () => {
    const store: StoredComment[] = [];
    const first = makeDeps(ghFake({ store, readyFails: true }));
    await recover(first.deps);
    assertEquals(
      parsePromotionRecord(store[0]!.body.split("\n")[0]!)?.status,
      "pending",
    );

    const second = makeDeps(ghFake({ store, readyFails: false }));
    const result = await recover(second.deps);

    assertEquals(result, { status: "continue" });
    assertEquals(store.length, 1);
    const record = parsePromotionRecord(store[0]!.body.split("\n")[0]!);
    assert(record !== null);
    assertEquals(record.status, "promoted");
  },
);
