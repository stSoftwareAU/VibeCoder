/**
 * Tests for the priority 1.65 auto-merge sweep (Issue #1082).
 *
 * Two invariants, both learnt from live deadlocks: the sweep is driven by the
 * monitored repo list rather than by claimable work (so a repo blocked by its
 * own PR is still visited), and it covers every push-capable fleet author
 * rather than this host's own login (so a sibling account's PR is not left
 * unattended, as `GRQ-GTC#305` was for five days).
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import { DeliveredFixRefreshHeld } from "../lib/delivered_fix_refresh.ts";
import {
  resetAnnouncedDraftsForTest,
  type SweepablePr,
  sweepAutoMerge,
} from "../lib/auto_merge_sweep.ts";
import {
  AutoMergeResult,
  type EnableAutoMergeResult,
} from "../lib/pr_auto_merge.ts";
import { checkPrBaseIntegrity } from "../lib/pr_base_integrity.ts";
import type { PrLiveStateReading } from "../lib/pr_live_state.ts";
import type { Logger, Result } from "../types.ts";
import {
  BRANCH_REFRESH_REFUSAL_FILE,
  type BranchRefreshRefusalState,
  notifyBranchRefreshRefusal,
  readBranchRefreshRefusals,
  updateBranchRefreshRefusals,
} from "../lib/branch_refresh_refusal_streak.ts";
import { FileLockTimeoutError } from "../lib/file_lock.ts";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { createLogger } from "../lib/logger.ts";
import {
  AUTHOR,
  BASE,
  FakeFleet,
  readyPr,
  REPO,
} from "./support/base_refresh_fleet.ts";

const REPOS = [
  "stSoftwareAU/VibeCoder",
  "stSoftwareAU/NEAT-AI-Ockham",
  "stSoftwareAU/GRQ-GTC",
];
const FLEET = ["VibeCoderST", "stservice"];

const warnings: { message: string }[] = [];
const infos: { message: string; context?: Record<string, unknown> }[] = [];
const errors: { message: string; context?: Record<string, unknown> }[] = [];
const logger: Pick<Logger, "info" | "warn" | "error"> = {
  info: (message: string, context?: Record<string, unknown>) => {
    infos.push({ message, context });
  },
  warn: (message: string) => {
    warnings.push({ message });
  },
  error: (message: string, context?: Record<string, unknown>) => {
    errors.push({ message, context });
  },
};

interface Harness {
  listed: { repo: string; authors: readonly string[] }[];
  /** PRs whose live state was re-read at the claim point (Issue #1774). */
  stateReads: { repo: string; prNumber: number }[];
  attempted: { repo: string; prNumber: number }[];
  /** Branch-update requests (Issue #2462). */
  updated: { repo: string; prNumber: number }[];
  recorded: { repo: string; prNumber: number; result: AutoMergeResult }[];
  invalidated: string[];
  /** Base-integrity checks (Issue #3433). */
  baseChecks: { repo: string; prNumber: number; armed: boolean }[];
}

function harness(
  prsByRepo: Record<string, SweepablePr[]>,
  overrides: {
    listOpenPrs?: (
      repo: string,
      authors: readonly string[],
    ) => Promise<readonly SweepablePr[]>;
    attemptMerge?: (repo: string, pr: SweepablePr) => Promise<{
      result: AutoMergeResult;
      message: string;
    }>;
    updateBranchFn?: (
      repo: string,
      prNumber: number,
    ) => Promise<{ ok: true; value: void } | { ok: false; error: Error }>;
    prLiveState?: (
      repo: string,
      pr: SweepablePr,
    ) => Promise<PrLiveStateReading>;
    checkBaseIntegrity?: (
      repo: string,
      pr: SweepablePr,
      armed: boolean,
    ) => Promise<
      | { action: "hold"; outcome: EnableAutoMergeResult }
      | { action: "proceed"; disarmed: boolean }
    >;
    isMergeQueueBase?: (repo: string, baseRefName: string) => Promise<boolean>;
  } = {},
) {
  const state: Harness = {
    listed: [],
    stateReads: [],
    attempted: [],
    updated: [],
    recorded: [],
    invalidated: [],
    baseChecks: [],
  };

  const options = {
    repos: REPOS,
    isRepoAllowed: (_repo: string) => true,
    fleetAuthors: FLEET,
    listOpenPrs: (repo: string, authors: readonly string[]) => {
      state.listed.push({ repo, authors });
      return overrides.listOpenPrs
        ? overrides.listOpenPrs(repo, authors)
        : Promise.resolve(prsByRepo[repo] ?? []);
    },
    prLiveState: (repo: string, pr: SweepablePr) => {
      state.stateReads.push({ repo, prNumber: pr.number });
      return overrides.prLiveState
        ? overrides.prLiveState(repo, pr)
        : Promise.resolve(
          { open: true, mergeable: "MERGEABLE" } as PrLiveStateReading,
        );
    },
    checkBaseIntegrity: (repo: string, pr: SweepablePr, armed: boolean) => {
      state.baseChecks.push({ repo, prNumber: pr.number, armed });
      return overrides.checkBaseIntegrity
        ? overrides.checkBaseIntegrity(repo, pr, armed)
        : Promise.resolve({ action: "proceed" as const, disarmed: false });
    },
    attemptMerge: (repo: string, pr: SweepablePr) => {
      state.attempted.push({ repo, prNumber: pr.number });
      return overrides.attemptMerge
        ? overrides.attemptMerge(repo, pr)
        : Promise.resolve({
          result: AutoMergeResult.MergedDirectly,
          message: `merged #${pr.number}`,
        });
    },
    updateBranchFn: (repo: string, prNumber: number): Promise<Result<void>> => {
      state.updated.push({ repo, prNumber });
      return overrides.updateBranchFn
        ? overrides.updateBranchFn(repo, prNumber)
        : Promise.resolve({ ok: true, value: undefined });
    },
    isMergeQueueBase: (repo: string, baseRefName: string) =>
      overrides.isMergeQueueBase
        ? overrides.isMergeQueueBase(repo, baseRefName)
        : Promise.resolve(false),
    recordOutcome: (
      repo: string,
      prNumber: number,
      outcome: { result: AutoMergeResult },
    ) => {
      state.recorded.push({ repo, prNumber, result: outcome.result });
    },
    invalidateOpenPrCache: (repo: string) => {
      state.invalidated.push(repo);
      return Promise.resolve();
    },
    logger,
  };

  return { state, options };
}

// ---------------------------------------------------------------------------
// The deadlock case — a repo with no claimable work is still visited
// ---------------------------------------------------------------------------

Deno.test("the sweep visits every monitored repo, including one with no claimable work", async () => {
  // NEAT-AI-Ockham has one open PR and, because that PR blocks every one of
  // its `work-on` issues, no claimable work at all. A work-driven sweep would
  // never revisit it and the block would be permanent.
  const { state, options } = harness({
    "stSoftwareAU/NEAT-AI-Ockham": [{ number: 116, baseRefName: "Develop" }],
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(result.value.reposVisited, REPOS);
  assertEquals(state.attempted, [{
    repo: "stSoftwareAU/NEAT-AI-Ockham",
    prNumber: 116,
  }]);
});

Deno.test("a repo outside the allowlist is skipped", async () => {
  const { state, options } = harness({
    "stSoftwareAU/GRQ-GTC": [{ number: 305 }],
  });
  options.isRepoAllowed = (repo: string) => repo !== "stSoftwareAU/GRQ-GTC";

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(
    result.value.reposVisited.includes("stSoftwareAU/GRQ-GTC"),
    false,
  );
  assertEquals(state.attempted, []);
});

// ---------------------------------------------------------------------------
// Author coverage — a sibling fleet account's PR is not invisible
// ---------------------------------------------------------------------------

Deno.test("the sweep lists PRs for every fleet author, not just this host", async () => {
  const { state, options } = harness({});

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  for (const listing of state.listed) {
    assertEquals([...listing.authors], FLEET);
  }
  assertEquals(state.listed.length, REPOS.length);
});

Deno.test("a sibling account's PR is attempted like any other", async () => {
  const { state, options } = harness({
    // Authored by `stservice` while the scanning host is `VibeCoderST`.
    "stSoftwareAU/GRQ-GTC": [{ number: 305, baseRefName: "Develop" }],
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.attempted, [{
    repo: "stSoftwareAU/GRQ-GTC",
    prNumber: 305,
  }]);
  assertEquals(result.value.prsAttempted, 1);
});

// ---------------------------------------------------------------------------
// Outcomes are recorded, failures are loud, and one bad repo is not fatal
// ---------------------------------------------------------------------------

Deno.test("every attempt's outcome is recorded", async () => {
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 1 }, { number: 2 }],
  });
  options.attemptMerge = (_repo, pr) =>
    Promise.resolve({
      result: pr.number === 1
        ? AutoMergeResult.MergedDirectly
        : AutoMergeResult.Deferred,
      message: "outcome",
    });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.recorded.map((r) => r.result), [
    AutoMergeResult.MergedDirectly,
    AutoMergeResult.Deferred,
  ]);
});

Deno.test("a repo whose PR listing fails is logged and the sweep continues", async () => {
  warnings.length = 0;
  const { state, options } = harness({
    "stSoftwareAU/GRQ-GTC": [{ number: 305 }],
  }, {
    listOpenPrs: (repo: string) => {
      if (repo === "stSoftwareAU/NEAT-AI-Ockham") {
        return Promise.reject(new Error("HTTP 502"));
      }
      return Promise.resolve(
        repo === "stSoftwareAU/GRQ-GTC" ? [{ number: 305 }] : [],
      );
    },
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.attempted, [{
    repo: "stSoftwareAU/GRQ-GTC",
    prNumber: 305,
  }]);
  assert(
    warnings.some((w) => w.message.includes("could not list open PRs")),
    "the skipped repo must be reported, not swallowed",
  );
});

Deno.test("a throwing merge attempt is logged and the next PR still runs", async () => {
  warnings.length = 0;
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 1 }, { number: 2 }],
  }, {
    attemptMerge: (_repo, pr) => {
      if (pr.number === 1) return Promise.reject(new Error("boom"));
      return Promise.resolve({
        result: AutoMergeResult.Enabled,
        message: "armed",
      });
    },
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.recorded.map((r) => r.prNumber), [2]);
  assert(warnings.some((w) => w.message.includes("Auto-merge attempt threw")));
});

Deno.test("the open-PR cache is invalidated only for repos an attempt touched", async () => {
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 1 }],
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.invalidated, ["stSoftwareAU/VibeCoder"]);
});

// ---------------------------------------------------------------------------
// The sweep records what it saw (Issue #1136)
//
// A whole pass used to produce one line — the priority's name. "No candidates"
// and "refused every candidate" therefore looked identical from outside, which
// is why an unarmed PR went unnoticed for five instances in a day.
// ---------------------------------------------------------------------------

Deno.test("a repo with no open fleet PR is logged as having no candidates", async () => {
  infos.length = 0;
  const { options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 1 }],
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  // Two of the three monitored repos had nothing to act on, and both said so.
  assertEquals(result.value.reposWithNoCandidates, [
    "stSoftwareAU/NEAT-AI-Ockham",
    "stSoftwareAU/GRQ-GTC",
  ]);
  const noCandidateRepos = infos
    .filter((i) => i.message.includes("no candidates"))
    .map((i) => i.context?.repo);
  assertEquals(noCandidateRepos, [
    "stSoftwareAU/NEAT-AI-Ockham",
    "stSoftwareAU/GRQ-GTC",
  ]);
});

Deno.test("a sweep that finds nothing anywhere still says so", async () => {
  infos.length = 0;
  const { state, options } = harness({});

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.attempted, []);
  assertEquals(result.value.prsAttempted, 0);
  assertEquals(result.value.reposWithNoCandidates, REPOS);
  assertEquals(
    infos.filter((i) => i.message.includes("no candidates")).length,
    REPOS.length,
  );
});

Deno.test("the candidates a repo contributes are named before they are attempted", async () => {
  infos.length = 0;
  const { options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 1133 }, { number: 1134 }],
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  const candidateLine = infos.find((i) => i.message.includes("candidates:"));
  assert(candidateLine, `expected a candidate line: ${JSON.stringify(infos)}`);
  assertEquals(candidateLine.context?.repo, "stSoftwareAU/VibeCoder");
  assertEquals(candidateLine.context?.prNumbers, "1133, 1134");
});

// ---------------------------------------------------------------------------
// Issue #1515: one quota exhaustion is one line, not one per repository
// ---------------------------------------------------------------------------

Deno.test("an exhausted quota costs one listing and one warning, and skips the remaining repos (Issue #1515)", async () => {
  const before = warnings.length;
  const { state, options } = harness({}, {
    listOpenPrs: () =>
      Promise.reject(
        new Error(
          "gh command skipped: GraphQL primary quota exhausted (API rate limit already exceeded) — in 7m",
        ),
      ),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.listed.length, 1, "the first refusal is the last call");
  assertEquals(result.value.reposVisited, [REPOS[0]]);
  const mine = warnings.slice(before).map((w) => w.message);
  assertEquals(mine.length, 1, mine.join("\n"));
  assert(mine[0]!.startsWith("Auto-merge sweep: GraphQL quota exhausted"));
  assert(mine[0]!.includes("skipped 3 of 3 repo(s)"));
});

// ---------------------------------------------------------------------------
// Issue #1774 — the cached listing is not proof the PR is still open
// ---------------------------------------------------------------------------

Deno.test("a PR closed since the cached listing receives no merge attempt", async () => {
  const { state, options } = harness(
    { "stSoftwareAU/VibeCoder": [{ number: 1732 }] },
    { prLiveState: () => Promise.resolve({ open: false, state: "CLOSED" }) },
  );

  const before = infos.length;
  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.attempted, [], "a closed PR must receive no write");
  assertEquals(state.recorded, []);
  assertEquals(state.invalidated, []);
  assertEquals(result.value.prsAttempted, 0);
  assertEquals(result.value.prsSkippedNotOpen, 1);
  assert(
    infos.slice(before).some((entry) =>
      entry.message.includes("skipped: PR closed") &&
      entry.context?.repo === "stSoftwareAU/VibeCoder" &&
      entry.context?.prNumber === 1732
    ),
    "the skip must name the repo and the PR number",
  );
});

Deno.test("a PR merged since the cached listing receives no merge attempt", async () => {
  const { state, options } = harness(
    { "stSoftwareAU/GRQ-GTC": [{ number: 305 }] },
    { prLiveState: () => Promise.resolve({ open: false, state: "MERGED" }) },
  );

  const before = infos.length;
  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.attempted, []);
  assert(
    infos.slice(before).some((entry) =>
      entry.message.includes("skipped: PR merged")
    ),
  );
});

Deno.test("an unreadable PR state is skipped this cycle, never attempted", async () => {
  const { state, options } = harness(
    { "stSoftwareAU/VibeCoder": [{ number: 9 }] },
    {
      prLiveState: () =>
        Promise.resolve({ unknown: true, error: "gh: exit 1" }),
    },
  );

  const before = warnings.length;
  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.attempted, [], "unknown must never be treated as open");
  assertEquals(result.value.prsSkippedNotOpen, 1);
  assert(
    warnings.slice(before).some((entry) =>
      entry.message.includes("skipped: PR state unknown")
    ),
    "an unreadable state must be loud, not silent",
  );
});

Deno.test("an open PR is attempted exactly as before, after one state read", async () => {
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42 }],
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.stateReads, [{
    repo: "stSoftwareAU/VibeCoder",
    prNumber: 42,
  }]);
  assertEquals(state.attempted, [{
    repo: "stSoftwareAU/VibeCoder",
    prNumber: 42,
  }]);
  assertEquals(result.value.prsAttempted, 1);
  assertEquals(result.value.prsSkippedNotOpen, 0);
});

// ---------------------------------------------------------------------------
// Draft PRs (Issue #1800)
// ---------------------------------------------------------------------------

Deno.test("a draft PR is skipped: no attempt, no outcome, announced once per process (Issue #1800)", async () => {
  resetAnnouncedDraftsForTest();
  infos.length = 0;
  warnings.length = 0;
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [
      { number: 1794, headRefName: "sync/1786-milestone-1653", isDraft: true },
      { number: 1792, headRefName: "issue-1753-x", isDraft: false },
    ],
  });

  const first = await sweepAutoMerge(options);
  assert(first.ok);
  assertEquals(state.attempted.map((a) => a.prNumber), [1792]);
  assertEquals(state.recorded.map((r) => r.prNumber), [1792]);
  assertEquals(first.value.prsAttempted, 1);
  const announced = () =>
    infos.filter((i) => i.message.includes("skipping draft PR"));
  assertEquals(announced().length, 1);
  assertEquals(announced()[0]!.context?.prNumber, 1794);
  assertEquals(warnings.length, 0);

  // The next sweep in the same process skips it silently.
  const second = await sweepAutoMerge(options);
  assert(second.ok);
  assertEquals(state.attempted.map((a) => a.prNumber), [1792, 1792]);
  assertEquals(announced().length, 1);
  resetAnnouncedDraftsForTest();
});

Deno.test("a PR whose draft state is unknown (older cache entry) is attempted as before (Issue #1800)", async () => {
  resetAnnouncedDraftsForTest();
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 7, headRefName: "issue-7-x" }],
  });
  const result = await sweepAutoMerge(options);
  assert(result.ok);
  assertEquals(state.attempted.map((a) => a.prNumber), [7]);
});

// ---------------------------------------------------------------------------
// Armed-and-behind PRs get a branch update (Issue #2462)
// ---------------------------------------------------------------------------

Deno.test("an armed, behind PR gets exactly one branch update and no merge attempt", async () => {
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42 }],
  }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind: true,
      }),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.updated, [{
    repo: "stSoftwareAU/VibeCoder",
    prNumber: 42,
  }]);
  assertEquals(state.attempted, []);
  assertEquals(state.recorded.map((r) => r.result), [
    AutoMergeResult.BranchUpdateRequested,
  ]);
});

Deno.test("repeated transient branch refresh refusals persist, notify once, and clear on recovery (Issue #4831)", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "branch-refresh-streak-" });
  const notifications: Array<
    { repo: string; prNumber: number; active: boolean; streak: number }
  > = [];
  const tracking = {
    update: (change: (state: BranchRefreshRefusalState) => Promise<void>) =>
      updateBranchRefreshRefusals(workDir, change),
    notify: (
      { repo, prNumber, active, entry }: {
        repo: string;
        prNumber: number;
        active: boolean;
        entry: { streak: number };
      },
    ) => {
      notifications.push({ repo, prNumber, active, streak: entry.streak });
      return Promise.resolve();
    },
  };
  const { options } = harness({ [VC]: [{ number: 4831 }] }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind: true,
      }),
    updateBranchFn: () =>
      Promise.resolve({
        ok: false as const,
        error: new Error(
          "required-check read failed: PR mergeability is still UNKNOWN",
        ),
      }),
  });
  try {
    errors.length = 0;
    const first = await sweepAutoMerge({
      ...options,
      repos: [VC],
      branchRefreshRefusals: tracking,
    });
    assert(first.ok);
    assertEquals(notifications, []);

    const second = await sweepAutoMerge({
      ...options,
      repos: [VC],
      branchRefreshRefusals: tracking,
    });
    assert(second.ok);
    assertEquals(notifications, [{
      repo: VC,
      prNumber: 4831,
      active: true,
      streak: 2,
    }]);
    assertEquals(errors.length, 1);

    const escalated = await readBranchRefreshRefusals(workDir);
    for (
      const interrupted of [
        {
          prLiveState: () =>
            Promise.resolve({ unknown: true as const, error: "read failed" }),
        },
        { checkBaseIntegrity: () => Promise.reject(new Error("read failed")) },
        {
          prLiveState: () =>
            Promise.resolve({
              open: true as const,
              armed: true,
              behind: false,
              mergeable: "UNKNOWN" as const,
            }),
        },
        {
          updateBranchFn: () =>
            Promise.resolve({
              ok: false as const,
              error: new Error(
                "required-check read failed: API rate limit exceeded",
              ),
            }),
        },
        { updateBranchFn: () => Promise.reject(new Error("HTTP 503")) },
      ]
    ) {
      const skipped = await sweepAutoMerge({
        ...options,
        ...interrupted,
        repos: [VC],
        branchRefreshRefusals: tracking,
      });
      assert(skipped.ok);
      assertEquals(await readBranchRefreshRefusals(workDir), escalated);
      assertEquals(notifications, [{
        repo: VC,
        prNumber: 4831,
        active: true,
        streak: 2,
      }]);
    }

    const afterRestart = {
      ...tracking,
      update: (change: (state: BranchRefreshRefusalState) => Promise<void>) =>
        updateBranchRefreshRefusals(workDir, change),
    };
    const third = await sweepAutoMerge({
      ...options,
      repos: [VC],
      branchRefreshRefusals: afterRestart,
    });
    assert(third.ok);
    assertEquals(notifications, [{
      repo: VC,
      prNumber: 4831,
      active: true,
      streak: 2,
    }]);

    const recovered = await sweepAutoMerge({
      ...options,
      repos: [VC],
      branchRefreshRefusals: {
        ...tracking,
        update: (change: (state: BranchRefreshRefusalState) => Promise<void>) =>
          updateBranchRefreshRefusals(workDir, change),
      },
      updateBranchFn: () => Promise.resolve({ ok: true, value: undefined }),
    });
    assert(recovered.ok);
    assertEquals(notifications, [
      { repo: VC, prNumber: 4831, active: true, streak: 2 },
      { repo: VC, prNumber: 4831, active: false, streak: 3 },
    ]);
    assertEquals((await readBranchRefreshRefusals(workDir)).size, 0);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("a different or permanent refusal does not advance a transient streak (Issue #4831)", async () => {
  const state: BranchRefreshRefusalState = new Map();
  const notifications: boolean[] = [];
  let behind = true;
  const { options } = harness({ [VC]: [{ number: 4832 }] }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind,
      }),
  });
  const tracking = {
    update: (change: (state: BranchRefreshRefusalState) => Promise<void>) =>
      change(state),
    notify: ({ active }: { active: boolean }) => {
      notifications.push(active);
      return Promise.resolve();
    },
  };
  const run = (message: string) =>
    sweepAutoMerge({
      ...options,
      repos: [VC],
      branchRefreshRefusals: tracking,
      updateBranchFn: () =>
        Promise.resolve({ ok: false as const, error: new Error(message) }),
    });

  assert(
    (await run("required-check read failed: PR mergeability is still UNKNOWN"))
      .ok,
  );
  assert((await run("permission denied")).ok);
  assertEquals(notifications, []);
  assert(
    (await run(
      "required-check read failed: PR test merge parents do not match its head and base",
    )).ok,
  );
  assertEquals(notifications, []);
  assert(
    (await run(
      "required-check read failed: PR test merge parents do not match its head and base",
    )).ok,
  );
  assertEquals(notifications, [true]);
  assert(
    (await run("required-check read failed: PR mergeability is still UNKNOWN"))
      .ok,
  );
  assertEquals(notifications, [true]);
  assert(
    (await run("required-check read failed: PR mergeability is still UNKNOWN"))
      .ok,
  );
  assertEquals(notifications, [true]);
  behind = false;
  assert((await run("unused transient refusal")).ok);
  assertEquals(notifications, [true]);
  assertEquals(state.get(`${VC}#4832`)?.reason, "test-merge-parents-stale");
  behind = true;
  const recovered = await sweepAutoMerge({
    ...options,
    repos: [VC],
    branchRefreshRefusals: tracking,
    updateBranchFn: () =>
      Promise.resolve({ ok: true as const, value: undefined }),
  });
  assert(recovered.ok);
  assertEquals(notifications, [true, false]);
  assertEquals(state.size, 0);
});

Deno.test("one stale-parent refusal followed by two UNKNOWN refusals escalates once (PR #5059 review)", async () => {
  const state: BranchRefreshRefusalState = new Map();
  const notifications: boolean[] = [];
  const errors: string[] = [];
  const { options } = harness({ [VC]: [{ number: 4833 }] }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind: true,
      }),
  });
  const tracking = {
    update: (change: (state: BranchRefreshRefusalState) => Promise<void>) =>
      change(state),
    notify: ({ active }: { active: boolean }) => {
      notifications.push(active);
      return Promise.resolve();
    },
  };
  const run = (message: string) =>
    sweepAutoMerge({
      ...options,
      repos: [VC],
      branchRefreshRefusals: tracking,
      logger: {
        info: () => {},
        warn: () => {},
        error: (message: string) => {
          errors.push(message);
        },
      },
      updateBranchFn: () =>
        Promise.resolve({
          ok: false as const,
          error: new Error(`required-check read failed: ${message}`),
        }),
    });

  assert(
    (await run("PR test merge parents do not match its head and base")).ok,
  );
  assertEquals(notifications, []);
  for (let pass = 0; pass < 2; pass++) {
    assert((await run("PR mergeability is still UNKNOWN")).ok);
  }
  // The refusal streak kept counting, so the #4831 escalation fired exactly
  // once: one fleet-health error and one comment.
  assertEquals(notifications, [true]);
  assertEquals(
    errors.filter((e) =>
      e === "Fleet health: repeated transient branch-refresh refusal"
    ).length,
    1,
  );
  assertEquals(state.get(`${VC}#4833`)?.reason, "test-merge-parents-stale");
});

Deno.test("a failed diagnostic comment still raises fleet health and retries the branch refresh (Issue #4831)", async () => {
  const state: BranchRefreshRefusalState = new Map();
  let updates = 0;
  errors.length = 0;
  const { options } = harness({ [VC]: [{ number: 4834 }] }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind: true,
      }),
    updateBranchFn: () => {
      updates++;
      return Promise.resolve({
        ok: false as const,
        error: new Error("PR mergeability is still UNKNOWN"),
      });
    },
  });
  const tracking = {
    update: (change: (state: BranchRefreshRefusalState) => Promise<void>) =>
      change(state),
    notify: () => Promise.reject(new Error("comment API unavailable")),
  };
  const sweep = () =>
    sweepAutoMerge({
      ...options,
      repos: [VC],
      branchRefreshRefusals: tracking,
    });

  assert((await sweep()).ok);
  assertEquals(errors.length, 0);
  assert((await sweep()).ok);
  assertEquals(errors.length, 1);
  assertEquals(updates, 2);
});

Deno.test("a refusal-state lock failure never aborts the pass or relabels a successful update (PR #5059 review)", async () => {
  warnings.length = 0;
  const { state, options } = harness({
    [VC]: [{ number: 5001 }, { number: 5002 }],
  }, {
    prLiveState: (_repo, pr) =>
      Promise.resolve(
        pr.number === 5001
          ? { open: true, mergeable: "MERGEABLE", armed: true, behind: true }
          : { open: true, mergeable: "MERGEABLE" },
      ),
  });
  const lockFailure = new FileLockTimeoutError(
    "/work/.branch_refresh_refusals_v1.lock",
    10_000,
    "another sweep",
  );

  const result = await sweepAutoMerge({
    ...options,
    repos: [VC],
    branchRefreshRefusals: {
      update: () => Promise.reject(lockFailure),
      notify: () => Promise.resolve(),
    },
  });

  assert(result.ok, "a lock failure must not fail the pass");
  assertEquals(state.updated, [{ repo: VC, prNumber: 5001 }]);
  assertEquals(
    state.recorded.filter((r) => r.prNumber === 5001).map((r) => r.result),
    [AutoMergeResult.BranchUpdateRequested],
    "a successful update is not relabelled as failed",
  );
  assertEquals(
    state.attempted,
    [{ repo: VC, prNumber: 5002 }],
    "the later PR is still processed",
  );
  assert(
    warnings.some((w) =>
      w.message.includes("could not update the branch-refresh refusal state")
    ),
    "the lock failure is logged, not swallowed",
  );
});

Deno.test("the refusal lock is not held while the diagnostic comment is posted, and notified is persisted afterwards (PR #5059 review)", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "refusal-notify-lock-" });
  const lockPath = `${workDir}/${BRANCH_REFRESH_REFUSAL_FILE}.lock`;
  const lockHeldDuringNotify: boolean[] = [];
  const tracking = {
    update: (change: (state: BranchRefreshRefusalState) => Promise<void>) =>
      updateBranchRefreshRefusals(workDir, change),
    notify: async () => {
      lockHeldDuringNotify.push(
        await Deno.stat(lockPath).then(() => true, () => false),
      );
    },
  };
  const { options } = harness({ [VC]: [{ number: 5003 }] }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind: true,
      }),
    updateBranchFn: () =>
      Promise.resolve({
        ok: false as const,
        error: new Error("PR mergeability is still UNKNOWN"),
      }),
  });
  const sweep = () =>
    sweepAutoMerge({
      ...options,
      repos: [VC],
      branchRefreshRefusals: tracking,
    });
  try {
    assert((await sweep()).ok);
    assertEquals(lockHeldDuringNotify, []);
    assert((await sweep()).ok);
    assertEquals(lockHeldDuringNotify, [false]);
    assertEquals(
      (await readBranchRefreshRefusals(workDir)).get(`${VC}#5003`)?.notified,
      true,
      "notified is persisted after the comment went out",
    );
    assert((await sweep()).ok);
    assertEquals(
      lockHeldDuringNotify,
      [false],
      "one comment, not one per pass",
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("branch-refresh escalation edits its trusted marker comment instead of duplicating it (Issue #4831)", async () => {
  const calls: string[][] = [];
  const comments: Array<{ id: number; body: string; author: string }> = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "api" && args[1]?.includes("/comments?")) {
      return JSON.stringify(comments);
    }
    if (args[0] === "pr" && args[1] === "comment") {
      comments.push({
        id: 1,
        body: args[args.indexOf("--body") + 1]!,
        author: "VibeCoderST",
      });
      return "https://github.com/org/repo/issues/4833#issuecomment-1";
    }
    if (args[0] === "api" && args[1] === "-X") {
      comments[0]!.body = args.find((arg) => arg.startsWith("body="))!.slice(5);
      return "";
    }
    throw new Error(`unexpected gh args: ${args.join(" ")}`);
  };
  const event = {
    repo: "org/repo",
    prNumber: 4833,
    entry: {
      reason: "mergeability-unknown" as const,
      streak: 2,
      lastSeenAtMs: 1,
      notified: true,
    },
    active: true,
  };
  const trusted = (login: string) => login === "VibeCoderST";

  await notifyBranchRefreshRefusal(event, gh, trusted);
  await notifyBranchRefreshRefusal(event, gh, trusted);
  await notifyBranchRefreshRefusal({ ...event, active: false }, gh, trusted);

  assertEquals(comments.length, 1);
  assertEquals(comments[0]!.author, "VibeCoderST");
  assert(comments[0]!.body.includes("Branch refresh recovered"));
  assertEquals(calls.filter((args) => args[0] === "pr").length, 1);
  assertEquals(
    calls.filter((args) => args[0] === "api" && args[1] === "-X").length,
    2,
  );
});

Deno.test("an armed, current PR gets no update call and is merge-attempted as usual", async () => {
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42 }],
  }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind: false,
      }),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.updated, []);
  assertEquals(state.attempted, [{
    repo: "stSoftwareAU/VibeCoder",
    prNumber: 42,
  }]);
});

Deno.test("an unarmed, behind PR gets no update call and is merge-attempted as before", async () => {
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42 }],
  }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: false,
        behind: true,
      }),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.updated, []);
  assertEquals(state.attempted, [{
    repo: "stSoftwareAU/VibeCoder",
    prNumber: 42,
  }]);
});

Deno.test("an armed, behind but conflicting PR gets no update call", async () => {
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42 }],
  }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "CONFLICTING",
        armed: true,
        behind: true,
      }),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.updated, []);
  assertEquals(state.attempted, [{
    repo: "stSoftwareAU/VibeCoder",
    prNumber: 42,
  }]);
});

Deno.test("a draft armed, behind PR gets no update call", async () => {
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42, isDraft: true }],
  }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind: true,
      }),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.updated, []);
  assertEquals(state.attempted, []);
});

Deno.test("a failed branch update is recorded and the sweep continues", async () => {
  warnings.length = 0;
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42 }, { number: 43 }],
  }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind: true,
      }),
    updateBranchFn: (_repo, prNumber) =>
      prNumber === 42
        ? Promise.resolve({
          ok: false,
          error: new Error("refused by GitHub"),
        })
        : Promise.resolve({ ok: true, value: undefined }),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.updated, [
    { repo: "stSoftwareAU/VibeCoder", prNumber: 42 },
    { repo: "stSoftwareAU/VibeCoder", prNumber: 43 },
  ]);
  // The failure is recorded under the failed outcome; the next PR still
  // gets its update (Issue #2462: no retry loop, never fatal).
  assertEquals(state.recorded.map((r) => r.result), [
    AutoMergeResult.Failed,
    AutoMergeResult.BranchUpdateRequested,
  ]);
  // The warn-on-failure level is `logAutoMergeOutcome`'s contract (the
  // production wiring); the sweep itself never throws and never retries.
  assertEquals(warnings.length, 0);
});

Deno.test("an armed, behind PR with changes requested gets no branch update (Issue #2702)", async () => {
  // On GRQ#5032 this update moved the head underneath the owner's
  // CHANGES_REQUESTED review. A blocked PR cannot merge, so there is nothing
  // to unblock: no update, no merge attempt, and an info line saying why.
  infos.length = 0;
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42 }],
  }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind: true,
        changesRequested: true,
      }),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.updated, []);
  assertEquals(state.attempted, []);
  assert(
    infos.some((line) =>
      line.message.includes("CHANGES_REQUESTED") &&
      line.context?.prNumber === 42
    ),
    JSON.stringify(infos),
  );
});

Deno.test("an armed, behind PR awaiting approval waits for its review", async () => {
  const autoMergeRequest = { enabledAt: "2026-01-01T00:00:00Z" };
  const fleet = new FakeFleet([readyPr(42, {
    reviewDecision: "REVIEW_REQUIRED",
    autoMergeRequest,
  })]);
  const lines: string[] = [];
  const gh = (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return Promise.resolve(JSON.stringify([{
        number: 42,
        headRefName: "feature-42",
        baseRefName: BASE,
        isDraft: false,
        labels: [],
      }]));
    }
    if (args[0] === "api" && args[1] === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            defaultBranchRef: { name: BASE },
            pullRequest: {
              headRefName: "feature-42",
              baseRefName: BASE,
              autoMergeRequest: fleet.prs.get(42)!.autoMergeRequest,
              timelineItems: { nodes: [] },
            },
          },
        },
      }));
    }
    return fleet.gh(args);
  };
  const workDir = await Deno.makeTempDir({ prefix: "review-wait-sweep-" });
  try {
    const { deps } = await createProductionRunCoreDeps({
      repoDir: workDir,
      workDir,
      githubUser: AUTHOR,
      logger: createLogger({ write: (line) => lines.push(line) }),
      config: {
        ...buildDefaultWorkerConfig(),
        workDir,
        repos: [REPO],
        allowedAuthors: [AUTHOR],
        fleetPrAuthors: [AUTHOR],
      },
      autoMergeGhCommandFn: gh,
    });
    assertEquals(await deps.ensureAutoMerge!(), { ok: true, value: undefined });
    assertEquals(
      fleet.prs.get(42),
      readyPr(42, {
        reviewDecision: "REVIEW_REQUIRED",
        autoMergeRequest,
      }),
    );
    assertEquals(
      lines.filter((line) => /\b(?:WARNING|ERROR):/.test(line)),
      [],
      "waiting for approval must not report a failed branch update",
    );
    assert(
      lines.some((line) =>
        line.includes("INFO:") && line.includes("REVIEW_REQUIRED")
      ),
      "the sweep explains that the current head awaits approval",
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("a requested review clears an escalated refusal even while mergeability is unknown", async () => {
  const entry = {
    reason: "mergeability-unknown" as const,
    streak: 2,
    lastSeenAtMs: Date.now(),
    notified: true,
  };
  const refusals: BranchRefreshRefusalState = new Map([[`${VC}#42`, entry]]);
  const notifications: boolean[] = [];
  const { state, options } = harness({ [VC]: [{ number: 42 }] }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        armed: true,
        behind: false,
        mergeable: "UNKNOWN",
        changesRequested: true,
      }),
  });
  const result = await sweepAutoMerge({
    ...options,
    branchRefreshRefusals: {
      update: (change) => change(refusals),
      notify: ({ active }) => {
        notifications.push(active);
        return Promise.resolve();
      },
    },
  });
  assert(result.ok);
  assertEquals(refusals.size, 0);
  assertEquals(notifications, [false]);
  assertEquals(state.attempted, []);
});

const SKIPPED_PRS: Array<
  [string, SweepablePr, Partial<PrLiveStateReading>]
> = [
  ["a draft", { number: 44, isDraft: true }, {}],
  ["a needs-human PR", { number: 44, labels: [{ name: "needs-human" }] }, {}],
  ["a PR with changes requested", { number: 44 }, { changesRequested: true }],
];
for (const [label, pr, live] of SKIPPED_PRS) {
  Deno.test(`a skipped PR (${label}) ends an escalated stale-parent refusal and marks its comment recovered, or on hold for needs-human (PR #5059 review, Issue #6122)`, async () => {
    const refusals: BranchRefreshRefusalState = new Map([[`${VC}#44`, {
      reason: "test-merge-parents-stale" as const,
      streak: 2,
      lastSeenAtMs: Date.now(),
      notified: true,
    }]]);
    const notifications: boolean[] = [];
    const held: (boolean | undefined)[] = [];
    const { options } = harness({ [VC]: [pr] }, {
      prLiveState: () =>
        Promise.resolve({
          open: true,
          armed: true,
          behind: true,
          mergeable: "MERGEABLE",
          ...live,
        } as PrLiveStateReading),
    });
    const result = await sweepAutoMerge({
      ...options,
      repos: [VC],
      branchRefreshRefusals: {
        update: (change) => change(refusals),
        notify: ({ active, heldForPerson }) => {
          notifications.push(active);
          held.push(heldForPerson);
          return Promise.resolve();
        },
      },
    });
    assert(result.ok);
    // The streak ends and the waiting comment no longer says it will retry.
    assertEquals(refusals.size, 0);
    assertEquals(notifications, [false]);
    // Only the needs-human skip is a hold (Issue #6122).
    assertEquals(held, [label === "a needs-human PR" ? true : undefined]);
  });
}

Deno.test("stale-parent, permanent, stale-parent refusals do not escalate: the permanent refusal ends the streak (PR #5059 review)", async () => {
  const state: BranchRefreshRefusalState = new Map();
  const notifications: boolean[] = [];
  const { options } = harness({ [VC]: [{ number: 4834 }] }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind: true,
      }),
  });
  const run = (message: string) =>
    sweepAutoMerge({
      ...options,
      repos: [VC],
      branchRefreshRefusals: {
        update: (change) => change(state),
        notify: ({ active }) => {
          notifications.push(active);
          return Promise.resolve();
        },
      },
      updateBranchFn: () =>
        Promise.resolve({ ok: false as const, error: new Error(message) }),
    });
  const stale =
    "required-check read failed: PR test merge parents do not match its head and base";
  assert((await run(stale)).ok);
  assert((await run("permission denied")).ok);
  assert((await run(stale)).ok);
  assertEquals(notifications, []);
  assertEquals(state.get(`${VC}#4834`)?.streak, 1);
});

Deno.test("an armed, behind PR labelled needs-human gets no branch update (owner rule 2026-11-01)", async () => {
  // A needs-human PR waits on a person: updating it only reruns CI.
  infos.length = 0;
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{
      number: 43,
      labels: [{ name: "needs-human" }],
    }],
  }, {
    prLiveState: () =>
      Promise.resolve({
        open: true,
        mergeable: "MERGEABLE",
        armed: true,
        behind: true,
      }),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.updated, []);
  assertEquals(state.attempted, []);
});

// ---------------------------------------------------------------------------
// Auto-merge follows the base (Issue #3433)
// ---------------------------------------------------------------------------

const ARMED_BEHIND: PrLiveStateReading = {
  open: true,
  mergeable: "MERGEABLE",
  armed: true,
  behind: true,
};

Deno.test("a held base check records its outcome and neither merges nor updates the branch, even armed and behind", async () => {
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42 }],
  }, {
    prLiveState: () => Promise.resolve(ARMED_BEHIND),
    checkBaseIntegrity: () =>
      Promise.resolve({
        action: "hold",
        outcome: {
          result: AutoMergeResult.HeldBaseRetargeted,
          message: "held",
        },
      }),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.baseChecks, [{
    repo: "stSoftwareAU/VibeCoder",
    prNumber: 42,
    armed: true,
  }]);
  assertEquals(state.updated, []);
  assertEquals(state.attempted, []);
  assertEquals(state.recorded.map((r) => r.result), [
    AutoMergeResult.HeldBaseRetargeted,
  ]);
});

Deno.test("a base check that disarmed an armed, behind PR gets no branch update and is merge-attempted afresh", async () => {
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42 }],
  }, {
    prLiveState: () => Promise.resolve(ARMED_BEHIND),
    checkBaseIntegrity: () =>
      Promise.resolve({ action: "proceed", disarmed: true }),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.updated, []);
  assertEquals(state.attempted.map((a) => a.prNumber), [42]);
});

Deno.test("a throwing base check is logged and the PR is not armed", async () => {
  warnings.length = 0;
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42 }, { number: 43 }],
  }, {
    checkBaseIntegrity: (_repo, pr) =>
      pr.number === 42
        ? Promise.reject(new Error("boom"))
        : Promise.resolve({ action: "proceed", disarmed: false }),
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.attempted.map((a) => a.prNumber), [43]);
  assert(warnings.some((w) => w.message.includes("base check threw")));
});

Deno.test("only the PRs the fleet listing returns are base-checked", async () => {
  const { state, options } = harness({
    "stSoftwareAU/VibeCoder": [{ number: 42 }],
  });

  const result = await sweepAutoMerge(options);

  assert(result.ok);
  assertEquals(state.baseChecks.map((c) => c.prNumber), [42]);
  assertEquals(state.listed[0]!.authors, FLEET);
});

/**
 * Issue #3433 spec: a human retarget of a non-fleet PR is untouched (the
 * Issue #2022 rule). Wires the real `checkPrBaseIntegrity` into the sweep.
 */
Deno.test("a human PR moved onto the default branch is never read or touched, while a fleet milestone-fix PR on main is disarmed and held", async () => {
  const FIX_HEAD = "milestone-fix/m1/pr-77-abc";
  const FIX = 9;
  const HUMAN = 4242;
  const all = [
    {
      author: "VibeCoderST",
      pr: { number: FIX, headRefName: FIX_HEAD, baseRefName: "main" },
    },
    {
      author: "a-human",
      pr: { number: HUMAN, headRefName: "feature-x", baseRefName: "main" },
    },
  ];
  const ghCalls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    ghCalls.push(args);
    if (args[0] === "api" && args[1] === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            defaultBranchRef: { name: "main" },
            pullRequest: {
              headRefName: FIX_HEAD,
              baseRefName: "main",
              autoMergeRequest: { enabledAt: "2026-01-01T00:00:00Z" },
              timelineItems: { nodes: [] },
            },
          },
        },
      }));
    }
    if (args[0] === "api") return Promise.resolve("[]");
    return Promise.resolve("");
  };
  const { state, options } = harness({}, {
    // Honours the authors argument rather than hard-coding the exclusion.
    listOpenPrs: (_repo, authors) =>
      Promise.resolve(
        all.filter((e) => authors.includes(e.author)).map((e) => e.pr),
      ),
    prLiveState: () =>
      Promise.resolve(
        {
          open: true,
          mergeable: "MERGEABLE",
          armed: true,
        } as PrLiveStateReading,
      ),
  });
  const result = await sweepAutoMerge({
    ...options,
    repos: ["stSoftwareAU/VibeCoder"],
    checkBaseIntegrity: (repo, pr, armed) =>
      checkPrBaseIntegrity({
        repo,
        pr,
        armed,
        gh,
        log: () => {},
        authorOptions: { fleetAuthors: FLEET },
      }),
  });

  assert(result.ok);
  // The human PR is never named by any gh call, nor listed, checked or recorded.
  assert(
    !ghCalls.some((c) => c.some((a) => a.includes(String(HUMAN)))),
    JSON.stringify(ghCalls),
  );
  assertEquals(state.stateReads.map((r) => r.prNumber), [FIX]);
  assertEquals(state.recorded.map((r) => r.prNumber), [FIX]);
  // The fleet milestone-fix PR on main is disarmed and held, not merge-attempted.
  assertEquals(state.recorded[0]!.result, AutoMergeResult.HeldBaseRetargeted);
  assertEquals(state.attempted, []);
  assertEquals(
    ghCalls.filter((c) =>
      c[0] === "pr" && c[1] === "merge" && c.includes("--disable-auto") &&
      c[2] === String(FIX)
    ).length,
    1,
  );
});

// ---------------------------------------------------------------------------
// The CI quality gate is the only merge gate (Issue #4291)
// ---------------------------------------------------------------------------

const VC = "stSoftwareAU/VibeCoder";

/**
 * A live read that still lists the retired `standing-violation` label, as
 * PRs raised before Issue #4291 do until the label is deleted.
 */
function liveWithStaleLabel(armed: boolean) {
  return () =>
    Promise.resolve(
      {
        open: true,
        mergeable: "MERGEABLE",
        armed,
        behind: false,
        labels: ["standing-violation"],
      } as PrLiveStateReading,
    );
}

Deno.test("Issue #4291: a PR still carrying the retired standing-violation label is attempted, armed or not", async () => {
  resetAnnouncedDraftsForTest();
  for (const armed of [false, true]) {
    const { state, options } = harness({ [VC]: [{ number: 100 }] }, {
      prLiveState: liveWithStaleLabel(armed),
    });

    const result = await sweepAutoMerge(options);

    assert(result.ok);
    assertEquals(state.attempted, [{ repo: VC, prNumber: 100 }]);
    assertEquals(state.baseChecks.map((c) => c.prNumber), [100]);
  }
});

Deno.test("auto-merge sweep distinguishes a delivered-fix hold from an ordinary refresh refusal", async () => {
  for (const held of [true, false]) {
    const message = held ? "delivered-fix trial required" : "network failure";
    const { options } = harness({ [REPOS[0]!]: [{ number: 42 }] }, {
      prLiveState: () =>
        Promise.resolve({
          open: true,
          mergeable: "MERGEABLE",
          armed: true,
          behind: true,
        }),
      updateBranchFn: () =>
        Promise.resolve({
          ok: false,
          error: held
            ? new DeliveredFixRefreshHeld(message)
            : new Error(message),
        }),
    });
    const outcomes: EnableAutoMergeResult[] = [];
    const result = await sweepAutoMerge({
      ...options,
      repos: [REPOS[0]!],
      recordOutcome: (_repo, _prNumber, outcome) => outcomes.push(outcome),
    });
    assert(result.ok);
    assertEquals(outcomes, [{
      result: AutoMergeResult.Failed,
      message: held ? message : `branch update failed: ${message}`,
    }]);
  }
});
