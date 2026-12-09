/**
 * Issue #5691: GitHub's update-branch refresh merges server-side, where the
 * delivered-fix guard never looks. A behind PR that overlaps a fix the base
 * delivered — or whose overlap could not be checked — keeps the #4613
 * refresh and all its gates, but must first pass a local, no-push trial
 * merge checked by the guard. A refused trial holds the PR with the evidence;
 * an independent PR (one side changed only paths the guard never reads) goes
 * straight to the refresh. No behind PR ever takes the
 * local merge-and-push path.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  executePrBranchUpdates,
  type PrBranchExecutionDeps,
  type PrBranchUpdateAction,
  resetPrConflictWarnings,
} from "../lib/pr_branch_update.ts";
import {
  loadPrBranchFailureStreaks,
  prBranchFailureKey,
  prBranchFailureStatePath,
  recordPrBranchUpdateFailure,
} from "../lib/pr_branch_update_failure_streak.ts";
import {
  acquireBranchUpdateLock,
  BRANCH_UPDATE_LOCK_PREFIX,
  releaseBranchUpdateLock,
} from "../lib/pr_branch_lock.ts";
import { requestReadyBranchUpdate } from "../lib/required_branch_checks_4613.ts";
import {
  AUTHOR,
  BASE,
  FakeFleet,
  headOf,
  movedHeadOf,
  readyPr,
  REPO,
} from "./support/base_refresh_fleet.ts";
import {
  type DeliveredFixOverlap,
  fetchDeliveredFixOverlap,
} from "../lib/delivered_fix_overlap.ts";
import { trialMergeDeliveredFixCheck } from "../lib/git_pull.ts";
import { NO_HOST_GIT_CONFIG } from "./support/no_host_git_config.ts";
import { git } from "./support/delivered_fix_fixture.ts";
import {
  BRANCH_FILES,
  DELIVERED_FILES,
  makeTrialOrigin,
} from "./support/review_trial_origin.ts";
import type { Logger, Result } from "../types.ts";

const REFUSAL =
  "Delivered-fix guard (Issue #5691): 1 finding(s) — src/replay.ts carries the obsolete value 30840";

interface Recorder {
  infos: string[];
  warnings: string[];
}

const noSleep = async () => {};

/** What a reader of the PR sees on GitHub: its head, and any lock left on it. */
function observe(fleet: FakeFleet, prNumber: number) {
  const pr = fleet.prs.get(prNumber)!;
  return {
    refreshed: pr.headRefOid !== headOf(prNumber),
    head: pr.headRefOid,
    locks: fleet.comments.filter((row) =>
      row.prNumber === prNumber &&
      row.body.startsWith(BRANCH_UPDATE_LOCK_PREFIX)
    ).length,
  };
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
    repo: REPO,
    prNumber: 42,
    branchName: "issue-42-fix-bug",
    baseBranch: BASE,
    behindBy: 3,
    reason: "behind",
    ...overrides,
  };
}

const INDEPENDENT: DeliveredFixOverlap = { status: "independent" };

/**
 * Deps whose overlap and trial checks answer by input: the overlap check
 * answers per head branch, and the trial refuses exactly the branches in
 * `refusedTrials`. The refresh and the lock are the production adapters over
 * the stateful fake GitHub, so the PR's head and its lock comments are what
 * the tests read back. A local merge-and-push is never allowed to run.
 */
function makeDeps(
  rec: Recorder,
  fleet: FakeFleet,
  overlapByBranch: Record<string, DeliveredFixOverlap>,
  refusedTrials: ReadonlySet<string>,
  overrides?: Partial<PrBranchExecutionDeps>,
): PrBranchExecutionDeps {
  return {
    workDir: "/tmp/work",
    logger: makeLogger(rec),
    setupRepo: async (repo: string, workDir: string) =>
      ({ ok: true, value: `${workDir}/${repo}` }) as Result<string>,
    getDefaultBranch: async () => BASE,
    performBranchUpdate: async () => {
      throw new Error("a behind PR must never take the local merge-and-push");
    },
    requestReadyRefresh: (repo, prNumber, base) =>
      requestReadyBranchUpdate(
        repo,
        prNumber,
        fleet.gh,
        base,
        undefined,
        noSleep,
        { fleetAuthors: [AUTHOR] },
        "test-branch-update",
      ),
    deliveredFixOverlap: async (repo, base, head) => {
      // An unexpected repo or base gets the answer that skips the trial, so
      // miswiring fails the test.
      if (repo !== REPO || base !== BASE) return INDEPENDENT;
      return overlapByBranch[head] ?? INDEPENDENT;
    },
    trialMergeDeliveredFixCheck: async ({ branchName }) =>
      refusedTrials.has(branchName)
        ? { ok: false, detail: REFUSAL }
        : { ok: true },
    workerId: "w1",
    acquireLock: (options) =>
      acquireBranchUpdateLock({
        ...options,
        ghCommandFn: fleet.gh,
        sleepFn: noSleep,
        authorOptions: { fleetAuthors: [AUTHOR] },
        log: () => {},
      }),
    releaseLock: (options) =>
      releaseBranchUpdateLock({ ...options, ghCommandFn: fleet.gh }),
    ...overrides,
  };
}

function newRecorder(): Recorder {
  return { infos: [], warnings: [] };
}

function newFleet(...prNumbers: number[]): FakeFleet {
  return new FakeFleet(prNumbers.map((n) => readyPr(n)));
}

const OVERLAP: DeliveredFixOverlap = {
  status: "overlap",
  files: ["lib/a.ts", "lib/b.ts"],
};

Deno.test("Issue #5691: an overlapping behind PR whose trial merge clears the guard keeps the GitHub refresh", async () => {
  const rec = newRecorder();
  const fleet = newFleet(42);
  const deps = makeDeps(
    rec,
    fleet,
    { "issue-42-fix-bug": OVERLAP },
    new Set(),
  );

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(result.value.details[0]?.status, "updated");
  // GitHub moved the branch to the refreshed head, and the lock is gone.
  assertEquals(observe(fleet, 42), {
    refreshed: true,
    head: movedHeadOf(42),
    locks: 0,
  });
  const cleared = rec.infos.find((m) => m.includes("trial merge cleared"));
  assertStringIncludes(cleared ?? "", "PR #42");
});

Deno.test("Issue #5691: an overlapping behind PR whose trial merge is refused is held with the evidence", async () => {
  const rec = newRecorder();
  const fleet = newFleet(42);
  const stateDir = await Deno.makeTempDir({ prefix: "pr_branch_5691_" });
  const statePath = prBranchFailureStatePath(stateDir);
  const deps = makeDeps(
    rec,
    fleet,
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
    streaks[prBranchFailureKey(REPO, "issue-42-fix-bug")]?.count,
    1,
  );

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(result.value.details.length, 1);
  assertEquals(result.value.details[0]?.status, "failed");
  assertStringIncludes(
    result.value.details[0]?.message ?? "",
    "Held: Delivered-fix guard (Issue #5691)",
  );
  // The remote branch is unchanged, and the lock taken for the trial is gone.
  assertEquals(observe(fleet, 42), {
    refreshed: false,
    head: headOf(42),
    locks: 0,
  });
  const warning = rec.warnings.find((m) => m.includes("held")) ?? "";
  assertStringIncludes(warning, "PR #42");
  assertStringIncludes(warning, "lib/a.ts, lib/b.ts");
  assertStringIncludes(warning, "30840");
});

Deno.test("Issue #5867: an overlapping behind PR whose trial merge conflicts is handed to the merge-conflict pass, never escalated as a failure", async () => {
  resetPrConflictWarnings();
  const conflict =
    "trial merge of main into issue-42-fix-bug conflicted: Auto-merging SECURITY.md | CONFLICT (content): Merge conflict in SECURITY.md";
  const rec = newRecorder();
  const fleet = newFleet(42);
  const stateDir = await Deno.makeTempDir({ prefix: "pr_branch_5867_" });
  const statePath = prBranchFailureStatePath(stateDir);
  const ghCalls: string[][] = [];
  const ghFn = (args: string[]) => {
    ghCalls.push(args);
    return Promise.reject(new Error(`unrouted: ${args.join(" ")}`));
  };

  try {
    // Three cycles: the failure threshold is 3, so a counted failure would
    // have filed the escalation on the third.
    for (const cycleId of ["cycle-0", "cycle-1", "cycle-2"]) {
      const deps = makeDeps(
        rec,
        fleet,
        { "issue-42-fix-bug": OVERLAP },
        new Set(),
        {
          trialMergeDeliveredFixCheck: async () => ({
            ok: false,
            detail: conflict,
            conflicted: true,
          }),
          failureStreak: { statePath, cycleId, ghFn },
        },
      );

      const result = await executePrBranchUpdates([makeAction()], deps);

      assertEquals(result.ok, true);
      if (!result.ok) return;
      assertEquals(result.value.details[0]?.status, "conflict");
      assertStringIncludes(
        result.value.details[0]?.message ?? "",
        "CONFLICT (content): Merge conflict in SECURITY.md",
      );
      assertEquals(result.value.conflictCount, 1);
      assertEquals(result.value.failedCount, 0);
    }

    const streaks = await loadPrBranchFailureStreaks(statePath);
    assertEquals(
      streaks[prBranchFailureKey(REPO, "issue-42-fix-bug")],
      undefined,
    );
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
  assertEquals(ghCalls, []);
  // The remote branch is unchanged, and no lock is left on the PR.
  assertEquals(observe(fleet, 42), {
    refreshed: false,
    head: headOf(42),
    locks: 0,
  });
  // Warned once per PR across the cycles, and it names the hand-off.
  const handed = rec.warnings.filter((m) => m.includes("merge-conflict pass"));
  assertEquals(handed.length, 1);
  assertStringIncludes(handed[0] ?? "", "PR #42");
});

Deno.test("Issue #5867: a conflicting trial merge clears a failure streak an earlier cycle recorded for the branch", async () => {
  resetPrConflictWarnings();
  const conflict =
    "trial merge of main into issue-42-fix-bug conflicted: CONFLICT (content): Merge conflict in SECURITY.md";
  const rec = newRecorder();
  const fleet = newFleet(42);
  const stateDir = await Deno.makeTempDir({ prefix: "pr_branch_5867_clear_" });
  const statePath = prBranchFailureStatePath(stateDir);
  const ghFn = (args: string[]) =>
    Promise.reject(new Error(`unrouted: ${args.join(" ")}`));
  const key = prBranchFailureKey(REPO, "issue-42-fix-bug");

  try {
    // Seed a streak as the pre-#5867 classification would have recorded it.
    for (const cycleId of ["old-0", "old-1"]) {
      await recordPrBranchUpdateFailure({
        statePath,
        report: {
          repo: REPO,
          prNumber: 42,
          branch: "issue-42-fix-bug",
          baseBranch: BASE,
          error: conflict,
        },
        cycleId,
        ghFn,
        log: () => {},
      });
    }
    // Positive control: the streak really is recorded before the run.
    const before = await loadPrBranchFailureStreaks(statePath);
    assertEquals(before[key]?.count, 2);

    const deps = makeDeps(
      rec,
      fleet,
      { "issue-42-fix-bug": OVERLAP },
      new Set(),
      {
        trialMergeDeliveredFixCheck: async () => ({
          ok: false,
          detail: conflict,
          conflicted: true,
        }),
        failureStreak: { statePath, cycleId: "new-2", ghFn },
      },
    );
    const result = await executePrBranchUpdates([makeAction()], deps);

    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(result.value.details[0]?.status, "conflict");
    const after = await loadPrBranchFailureStreaks(statePath);
    assertEquals(after[key], undefined);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Issue #5691: an uncheckable behind PR is trial-merged with its own branch and base, and held when refused", async () => {
  const rec = newRecorder();
  const fleet = newFleet(9);
  const action = makeAction({
    prNumber: 9,
    branchName: "issue-9-big",
    baseBranch: BASE,
  });
  const deps = makeDeps(
    rec,
    fleet,
    { "issue-9-big": { status: "unknown", detail: "compare timed out" } },
    new Set(["issue-9-big"]),
  );

  const result = await executePrBranchUpdates([action], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(observe(fleet, 9).refreshed, false);
  assertEquals(result.value.details[0]?.status, "failed");
  assertStringIncludes(result.value.details[0]?.message ?? "", REFUSAL);
  const unknown = rec.warnings.find((m) => m.includes("compare timed out"));
  assertStringIncludes(unknown ?? "", "PR #9");
});

Deno.test("Issue #5691: an independent behind PR is refreshed with no trial merge", async () => {
  const rec = newRecorder();
  const fleet = newFleet(42);
  // Refusing every branch proves the trial is skipped, not that it passed.
  const deps = makeDeps(rec, fleet, {}, new Set(["issue-42-fix-bug"]));

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(result.value.details[0]?.status, "updated");
  assertEquals(observe(fleet, 42).refreshed, true);
});

Deno.test("Issue #5691: an overlapping PR whose repository setup fails is held, not refreshed", async () => {
  const rec = newRecorder();
  const fleet = newFleet(42);
  const deps = makeDeps(
    rec,
    fleet,
    { "issue-42-fix-bug": OVERLAP },
    new Set(),
    {
      setupRepo: async () => ({
        ok: false,
        error: new Error("clone failed: disk full"),
      }),
    },
  );

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(result.value.details[0]?.status, "failed");
  assertStringIncludes(
    result.value.details[0]?.message ?? "",
    "Held: trial merge could not run — repository setup: clone failed: disk full",
  );
  assertEquals(observe(fleet, 42), {
    refreshed: false,
    head: headOf(42),
    locks: 0,
  });
});

Deno.test("Issue #5691: in one pass only the independent PR is refreshed when the overlapping one is refused", async () => {
  const rec = newRecorder();
  const fleet = newFleet(42, 43);
  const deps = makeDeps(
    rec,
    fleet,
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
  assertEquals(observe(fleet, 42).refreshed, false);
  assertEquals(observe(fleet, 43).refreshed, true);
  const statuses = result.value.details.map((d) => `${d.prNumber}:${d.status}`);
  assertEquals(statuses, ["42:failed", "43:updated"]);
});

Deno.test("Issue #5691: without a trial merge wired, an overlapping PR is refreshed with a warning that it is unchecked", async () => {
  const rec = newRecorder();
  const fleet = newFleet(42);
  const deps = makeDeps(
    rec,
    fleet,
    { "issue-42-fix-bug": OVERLAP },
    new Set(),
    { trialMergeDeliveredFixCheck: undefined },
  );

  const result = await executePrBranchUpdates([makeAction()], deps);

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(observe(fleet, 42).refreshed, true);
  const unchecked = rec.warnings.find((m) => m.includes("unchecked"));
  assertStringIncludes(unchecked ?? "", "PR #42");
});

/**
 * A compare API answering the two lists for `branch` against `main`: what the
 * base delivered (`branch...main`) and what the branch changed (`main...branch`).
 */
function compareGh(
  branch: string,
  branchFiles: string[],
): (args: string[]) => Promise<string> {
  const answers: Record<string, string[]> = {
    [`repos/${REPO}/compare/${branch}...${BASE}`]: DELIVERED_FILES,
    [`repos/${REPO}/compare/${BASE}...${branch}`]: branchFiles,
  };
  return (args) => {
    const answer = answers[args[1] ?? ""];
    return answer === undefined || args[0] !== "api"
      ? Promise.reject(new Error(`unexpected gh args ${args.join(" ")}`))
      : Promise.resolve(JSON.stringify(answer));
  };
}

Deno.test("Issue #5691: a PR restoring an obsolete value through a differently named file is held by the real trial, and a docs-only PR is refreshed with no trial", async () => {
  const origin = await makeTrialOrigin();
  const cloneRoot = await Deno.makeTempDir({ prefix: "pr_branch_5691_clone_" });
  try {
    const rec = newRecorder();
    const fleet = newFleet(42, 43);
    let refreshes: number[] = [];
    let trials: string[] = [];
    const deps = makeDeps(rec, fleet, {}, new Set(), {
      requestReadyRefresh: (repo, prNumber, base) => {
        refreshes = [...refreshes, prNumber];
        return requestReadyBranchUpdate(
          repo,
          prNumber,
          fleet.gh,
          base,
          undefined,
          noSleep,
          { fleetAuthors: [AUTHOR] },
          "test-branch-update",
        );
      },
      // The REAL overlap check over a fake compare API.
      deliveredFixOverlap: (repo, base, head) =>
        fetchDeliveredFixOverlap(
          repo,
          base,
          head,
          compareGh(
            head,
            head === "stale" ? BRANCH_FILES.stale : ["docs/notes.md"],
          ),
        ),
      // The REAL trial merge over a real clone of the bare origin.
      trialMergeDeliveredFixCheck: async ({ branchName, baseBranch }) => {
        trials = [...trials, branchName];
        const cwd = `${cloneRoot}/clone-${trials.length}`;
        await git(cloneRoot, [
          "clone",
          "--no-checkout",
          "--quiet",
          origin.bare,
          cwd,
        ]);
        await git(cwd, ["config", "user.name", "t"]);
        await git(cwd, ["config", "user.email", "t@example.com"]);
        return await trialMergeDeliveredFixCheck(branchName, baseBranch, {
          cwd,
          env: NO_HOST_GIT_CONFIG,
        });
      },
    });
    const actions = [
      makeAction({ prNumber: 42, branchName: "stale" }),
      makeAction({ prNumber: 43, branchName: "docs-only" }),
    ];

    const result = await executePrBranchUpdates(actions, deps);

    assertEquals(result.ok, true);
    if (!result.ok) return;
    const [stale, docs] = result.value.details;
    assertEquals(stale?.status, "failed");
    assertStringIncludes(stale?.message ?? "", "Delivered-fix guard");
    assertEquals(observe(fleet, 42).refreshed, false);
    assertEquals(docs?.status, "updated");
    assertEquals(observe(fleet, 43).refreshed, true);
    // The stale PR never reached the refresh; the docs-only PR never needed a trial.
    assertEquals(refreshes, [43]);
    assertEquals(trials, ["stale"]);
    // A cross-file route is expected, so it is logged at info, not warn.
    assertEquals(
      rec.infos.some((m) =>
        m.includes("PR #42") && m.includes("differently named file")
      ),
      true,
    );
    assertEquals(
      rec.warnings.some((m) => m.includes("trial-merging locally")),
      false,
    );
  } finally {
    await Deno.remove(cloneRoot, { recursive: true });
    await origin.dispose();
  }
});
