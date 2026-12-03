/**
 * Issue #5691: a behind PR that overlaps a fix the base delivered is updated
 * through the guarded local merge rather than GitHub's update-branch refresh,
 * which merges server-side where the delivered-fix guard never looks. An
 * independent PR keeps the GitHub refresh exactly as before.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  executePrBranchUpdates,
  type PrBranchExecutionDeps,
  type PrBranchUpdateAction,
} from "../lib/pr_branch_update.ts";
import type { BranchUpdateLockResult } from "../lib/pr_branch_lock.ts";
import type { DeliveredFixOverlap } from "../lib/delivered_fix_overlap.ts";
import type { Logger, Result } from "../types.ts";

interface Recorder {
  infos: string[];
  warnings: string[];
  /** Branches `requestReadyRefresh` was asked to refresh, as `repo#pr@base`. */
  refreshed: string[];
  /** `performBranchUpdate` calls, as `branch<-base:reason`. */
  localUpdates: string[];
  /** Ordered lock/update events, for the lock-held assertion. */
  events: string[];
}

function makeLogger(rec: Recorder): Logger {
  const noop = () => {};
  return {
    info: (m: string) => {
      rec.infos.push(m);
    },
    warn: (m: string) => {
      rec.warnings.push(m);
    },
    error: noop,
    debug: noop,
    security: noop,
    skipReason: noop,
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  } as Logger;
}

function makeAction(
  overrides?: Partial<PrBranchUpdateAction>,
): PrBranchUpdateAction {
  return {
    repo: "org/repo",
    prNumber: 42,
    branchName: "issue-42-fix-bug",
    baseBranch: "main",
    behindBy: 3,
    reason: "behind",
    ...overrides,
  };
}

function makeDeps(
  rec: Recorder,
  overlapByBranch: Record<string, DeliveredFixOverlap> | undefined,
  overrides?: Partial<PrBranchExecutionDeps>,
): PrBranchExecutionDeps {
  return {
    workDir: "/tmp/work",
    logger: makeLogger(rec),
    setupRepo: async (repo: string, _workDir: string) =>
      ({ ok: true, value: `/tmp/work/${repo}` }) as Result<string>,
    getDefaultBranch: async () => "main",
    performBranchUpdate: async (params) => {
      rec.localUpdates.push(
        `${params.branchName}<-${params.baseBranch}:${params.reason}`,
      );
      rec.events.push(`local:${params.branchName}`);
      return {
        ok: true,
        value: `Merged ${params.baseBranch} into ${params.branchName}`,
      };
    },
    requestReadyRefresh: async (repo, prNumber, base) => {
      rec.refreshed.push(`${repo}#${prNumber}@${base}`);
      rec.events.push(`refresh:${prNumber}`);
      return { ok: true, value: undefined };
    },
    ...(overlapByBranch
      ? {
        deliveredFixOverlap: async (
          repo: string,
          base: string,
          head: string,
        ) => {
          // Answers by input: an unexpected repo/base/head gets an answer
          // that sends the PR the wrong way, so miswiring fails the test.
          if (repo !== "org/repo" || base !== "main") {
            return { status: "independent", deliveredFiles: 0 } as const;
          }
          return overlapByBranch[head] ??
            ({ status: "independent", deliveredFiles: 0 } as const);
        },
      }
      : {}),
    ...overrides,
  };
}

function newRecorder(): Recorder {
  return {
    infos: [],
    warnings: [],
    refreshed: [],
    localUpdates: [],
    events: [],
  };
}

Deno.test("Issue #5691: an overlapping behind PR takes the guarded local merge, not the GitHub refresh", async () => {
  const rec = newRecorder();
  const deps = makeDeps(rec, {
    "issue-42-fix-bug": {
      status: "overlap",
      files: ["lib/a.ts", "lib/b.ts"],
    },
  }, {
    workerId: "w1",
    acquireLock: async () => ({
      ok: true,
      value: { acquired: true, lockCommentId: 777 } as BranchUpdateLockResult,
    }),
    releaseLock: async ({ lockCommentId }) => {
      rec.events.push(`release:${lockCommentId}`);
      return { ok: true, value: undefined };
    },
  });

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.refreshed, []);
  assertEquals(rec.localUpdates, ["issue-42-fix-bug<-main:behind"]);
  // The PR's lock is still held through the local merge and released after.
  assertEquals(rec.events, ["local:issue-42-fix-bug", "release:777"]);
  assertEquals(result.value.details, [{
    repo: "org/repo",
    prNumber: 42,
    branchName: "issue-42-fix-bug",
    status: "updated",
    message: "Merged main into issue-42-fix-bug",
  }]);
  const line = rec.infos.find((m) => m.includes("overlaps a fix"));
  assertEquals(line !== undefined, true, rec.infos.join(" | "));
  assertStringIncludes(
    line!,
    "overlaps a fix the base delivered (lib/a.ts, lib/b.ts)",
  );
  assertStringIncludes(line!, "guarded local merge");
});

Deno.test("Issue #5691: a long overlap list is trimmed to five files and a count", async () => {
  const rec = newRecorder();
  const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"];
  const deps = makeDeps(rec, {
    "issue-42-fix-bug": { status: "overlap", files },
  });

  await executePrBranchUpdates([makeAction()], deps);

  const line = rec.infos.find((m) => m.includes("overlaps a fix"));
  assertStringIncludes(
    line ?? "",
    "(a.ts, b.ts, c.ts, d.ts, e.ts and 2 more)",
  );
});

Deno.test("Issue #5691: an independent behind PR keeps the GitHub refresh", async () => {
  const rec = newRecorder();
  const deps = makeDeps(rec, {
    "issue-42-fix-bug": { status: "independent", deliveredFiles: 4 },
  });

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.refreshed, ["org/repo#42@main"]);
  assertEquals(rec.localUpdates, []);
  assertEquals(result.value.details[0]?.status, "updated");
  assertEquals(
    result.value.details[0]?.message,
    "GitHub branch refresh requested",
  );
});

Deno.test("Issue #5691: an uncheckable behind PR takes the guarded local merge and logs why", async () => {
  const rec = newRecorder();
  const deps = makeDeps(rec, {
    "issue-42-fix-bug": {
      status: "unknown",
      detail: "compare API returned 502",
    },
  });

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.refreshed, []);
  assertEquals(rec.localUpdates, ["issue-42-fix-bug<-main:behind"]);
  assertEquals(result.value.details[0]?.status, "updated");
  const line = rec.infos.find((m) => m.includes("could not be checked"));
  assertStringIncludes(line ?? "", "(compare API returned 502)");
  assertStringIncludes(line ?? "", "PR #42 (issue-42-fix-bug)");
});

Deno.test("Issue #5691: a guard refusal on the local merge is reported as a failed update", async () => {
  const rec = newRecorder();
  const refusal = "Merging 'origin/main' into 'issue-42-fix-bug' was undone: " +
    "Delivered-fix guard (Issue #5691): 1 finding(s) — lib/a.ts re-adds a " +
    "line the base removed";
  const deps = makeDeps(rec, {
    "issue-42-fix-bug": { status: "overlap", files: ["lib/a.ts"] },
  }, {
    performBranchUpdate: async (params) => {
      rec.localUpdates.push(
        `${params.branchName}<-${params.baseBranch}:${params.reason}`,
      );
      return { ok: false, error: new Error(refusal) };
    },
    getPrState: async () => "OPEN",
  });

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.refreshed, []);
  assertEquals(rec.localUpdates, ["issue-42-fix-bug<-main:behind"]);
  assertEquals(result.value.failedCount, 1);
  assertEquals(result.value.details[0]?.status, "failed");
  assertStringIncludes(
    result.value.details[0]?.message ?? "",
    "was undone: Delivered-fix guard (Issue #5691): 1 finding(s)",
  );
  assertStringIncludes(
    rec.warnings.find((w) => w.includes("PR #42")) ?? "",
    "Delivered-fix guard (Issue #5691)",
  );
});

Deno.test("Issue #5691: in one pass an overlapping PR merges locally while an independent one is refreshed", async () => {
  const rec = newRecorder();
  const deps = makeDeps(rec, {
    "issue-7-touches-fix": { status: "overlap", files: ["lib/fix.ts"] },
    "issue-8-elsewhere": { status: "independent", deliveredFiles: 1 },
  });

  const result = await executePrBranchUpdates([
    makeAction({ prNumber: 7, branchName: "issue-7-touches-fix" }),
    makeAction({ prNumber: 8, branchName: "issue-8-elsewhere" }),
  ], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.localUpdates, ["issue-7-touches-fix<-main:behind"]);
  assertEquals(rec.refreshed, ["org/repo#8@main"]);
  assertEquals(
    result.value.details.map((d) => [d.prNumber, d.status, d.message]),
    [
      [7, "updated", "Merged main into issue-7-touches-fix"],
      [8, "updated", "GitHub branch refresh requested"],
    ],
  );
});

Deno.test("Issue #5691: without the overlap check every behind PR keeps the GitHub refresh", async () => {
  const rec = newRecorder();
  const deps = makeDeps(rec, undefined);

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  assertEquals(rec.refreshed, ["org/repo#42@main"]);
  assertEquals(rec.localUpdates, []);
});
