/**
 * Issue #5691: GitHub's update-branch refresh merges server-side, where the
 * delivered-fix guard never looks. A behind PR that overlaps a fix the base
 * delivered — or whose overlap could not be checked — keeps the #4613
 * refresh and all its gates, but must first pass a local, no-push trial
 * merge checked by the guard. A refused trial holds the PR with the evidence;
 * an independent PR goes straight to the refresh. No behind PR ever takes the
 * local merge-and-push path.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  executePrBranchUpdates,
  type PrBranchExecutionDeps,
  type PrBranchUpdateAction,
} from "../lib/pr_branch_update.ts";
import {
  loadPrBranchFailureStreaks,
  prBranchFailureKey,
  prBranchFailureStatePath,
} from "../lib/pr_branch_update_failure_streak.ts";
import type { BranchUpdateLockResult } from "../lib/pr_branch_lock.ts";
import type { DeliveredFixOverlap } from "../lib/delivered_fix_overlap.ts";
import type { Logger, Result } from "../types.ts";

const REFUSAL =
  "Delivered-fix guard (Issue #5691): 1 finding(s) — src/replay.ts carries the obsolete value 30840";

interface Recorder {
  infos: string[];
  warnings: string[];
  /** Branches `requestReadyRefresh` was asked to refresh, as `repo#pr@base`. */
  refreshed: string[];
  /** `performBranchUpdate` calls, as `branch<-base:reason`. */
  localUpdates: string[];
  /** Locks released, by lock comment id. */
  released: number[];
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

const INDEPENDENT: DeliveredFixOverlap = { status: "independent" };

/**
 * Deps whose fakes answer by input: the overlap check answers per head
 * branch, and the trial refuses exactly the branches in `refusedTrials`.
 */
function makeDeps(
  rec: Recorder,
  overlapByBranch: Record<string, DeliveredFixOverlap>,
  refusedTrials: ReadonlySet<string>,
  overrides?: Partial<PrBranchExecutionDeps>,
): PrBranchExecutionDeps {
  return {
    workDir: "/tmp/work",
    logger: makeLogger(rec),
    setupRepo: async (repo: string, workDir: string) =>
      ({ ok: true, value: `${workDir}/${repo}` }) as Result<string>,
    getDefaultBranch: async () => "main",
    performBranchUpdate: async (params) => {
      rec.localUpdates.push(
        `${params.branchName}<-${params.baseBranch}:${params.reason}`,
      );
      return { ok: true, value: "merged" };
    },
    requestReadyRefresh: async (repo, prNumber, base) => {
      rec.refreshed.push(`${repo}#${prNumber}@${base}`);
      return { ok: true, value: undefined };
    },
    deliveredFixOverlap: async (repo, base, head) => {
      // An unexpected repo or base gets the answer that skips the trial, so
      // miswiring fails the test.
      if (repo !== "org/repo" || base !== "main") return INDEPENDENT;
      return overlapByBranch[head] ?? INDEPENDENT;
    },
    trialMergeDeliveredFixCheck: async ({ branchName }) =>
      refusedTrials.has(branchName)
        ? { ok: false, detail: REFUSAL }
        : { ok: true },
    workerId: "w1",
    acquireLock: async ({ prNumber }) => ({
      ok: true,
      value: {
        acquired: true,
        lockCommentId: 700 + prNumber,
      } as BranchUpdateLockResult,
    }),
    releaseLock: async ({ lockCommentId }) => {
      rec.released.push(lockCommentId);
      return { ok: true, value: undefined };
    },
    ...overrides,
  };
}

function newRecorder(): Recorder {
  return {
    infos: [],
    warnings: [],
    refreshed: [],
    localUpdates: [],
    released: [],
  };
}

const OVERLAP: DeliveredFixOverlap = {
  status: "overlap",
  files: ["lib/a.ts", "lib/b.ts"],
};

Deno.test("Issue #5691: an overlapping behind PR whose trial merge clears the guard keeps the GitHub refresh", async () => {
  const rec = newRecorder();
  const deps = makeDeps(rec, { "issue-42-fix-bug": OVERLAP }, new Set());

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.refreshed, ["org/repo#42@main"]);
  assertEquals(rec.localUpdates, []);
  assertEquals(result.value.details[0]?.status, "updated");
  assertEquals(rec.released, [742]);
  const cleared = rec.infos.find((m) => m.includes("trial merge cleared"));
  assertStringIncludes(cleared ?? "", "PR #42");
});

Deno.test("Issue #5691: an overlapping behind PR whose trial merge is refused is held with the evidence", async () => {
  const rec = newRecorder();
  const stateDir = await Deno.makeTempDir({ prefix: "pr_branch_5691_" });
  const statePath = prBranchFailureStatePath(stateDir);
  const deps = makeDeps(
    rec,
    { "issue-42-fix-bug": OVERLAP },
    new Set(["issue-42-fix-bug"]),
    {
      failureStreak: {
        statePath,
        cycleId: "cycle-0",
        ghFn: (args) => Promise.reject(new Error(`unrouted: ${args}`)),
      },
    },
  );

  let result: Awaited<ReturnType<typeof executePrBranchUpdates>>;
  let streaks: Awaited<ReturnType<typeof loadPrBranchFailureStreaks>>;
  try {
    result = await executePrBranchUpdates([makeAction()], deps);
    streaks = await loadPrBranchFailureStreaks(statePath);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
  // The hold counts toward the #335 failure streak like any other failure.
  assertEquals(
    streaks[prBranchFailureKey("org/repo", "issue-42-fix-bug")]?.count,
    1,
  );

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.refreshed, []);
  assertEquals(rec.localUpdates, []);
  assertEquals(result.value.details.length, 1);
  assertEquals(result.value.details[0]?.status, "failed");
  assertStringIncludes(
    result.value.details[0]?.message ?? "",
    "Held: Delivered-fix guard (Issue #5691)",
  );
  assertEquals(rec.released, [742]);
  const warning = rec.warnings.find((m) => m.includes("held")) ?? "";
  assertStringIncludes(warning, "PR #42");
  assertStringIncludes(warning, "lib/a.ts, lib/b.ts");
  assertStringIncludes(warning, "30840");
});

Deno.test("Issue #5691: an uncheckable behind PR is trial-merged with its own branch and base, and held when refused", async () => {
  const rec = newRecorder();
  const action = makeAction({
    prNumber: 9,
    branchName: "issue-9-big",
    baseBranch: "main",
  });
  const deps = makeDeps(
    rec,
    { "issue-9-big": { status: "unknown", detail: "compare timed out" } },
    new Set(["issue-9-big"]),
  );

  const result = await executePrBranchUpdates([action], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.refreshed, []);
  assertEquals(result.value.details[0]?.status, "failed");
  assertStringIncludes(result.value.details[0]?.message ?? "", REFUSAL);
  const unknown = rec.warnings.find((m) => m.includes("compare timed out"));
  assertStringIncludes(unknown ?? "", "PR #9");
});

Deno.test("Issue #5691: an independent behind PR is refreshed with no trial merge", async () => {
  const rec = newRecorder();
  const deps = makeDeps(rec, {}, new Set(["issue-42-fix-bug"]));

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.refreshed, ["org/repo#42@main"]);
  assertEquals(rec.localUpdates, []);
});

Deno.test("Issue #5691: an overlapping PR whose repository setup fails is held, not refreshed", async () => {
  const rec = newRecorder();
  const deps = makeDeps(rec, { "issue-42-fix-bug": OVERLAP }, new Set(), {
    setupRepo: async () => ({
      ok: false,
      error: new Error("clone failed: disk full"),
    }),
  });

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.refreshed, []);
  assertEquals(rec.localUpdates, []);
  assertEquals(result.value.details[0]?.status, "failed");
  assertStringIncludes(
    result.value.details[0]?.message ?? "",
    "Held: trial merge could not run — repository setup: clone failed: disk full",
  );
  assertEquals(rec.released, [742]);
});

Deno.test("Issue #5691: in one pass only the independent PR is refreshed when the overlapping one is refused", async () => {
  const rec = newRecorder();
  const deps = makeDeps(
    rec,
    { "issue-42-fix-bug": OVERLAP },
    new Set(["issue-42-fix-bug"]),
  );
  const actions = [
    makeAction(),
    makeAction({ prNumber: 43, branchName: "issue-43-docs" }),
  ];

  const result = await executePrBranchUpdates(actions, deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.refreshed, ["org/repo#43@main"]);
  assertEquals(rec.localUpdates, []);
  const statuses = result.value.details.map((d) => `${d.prNumber}:${d.status}`);
  assertEquals(statuses, ["42:failed", "43:updated"]);
});

Deno.test("Issue #5691: without a trial merge wired, an overlapping PR is refreshed with a warning that it is unchecked", async () => {
  const rec = newRecorder();
  const deps = makeDeps(rec, { "issue-42-fix-bug": OVERLAP }, new Set(), {
    trialMergeDeliveredFixCheck: undefined,
  });

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(rec.refreshed, ["org/repo#42@main"]);
  assertEquals(rec.localUpdates, []);
  const unchecked = rec.warnings.find((m) => m.includes("unchecked"));
  assertStringIncludes(unchecked ?? "", "PR #42");
});
