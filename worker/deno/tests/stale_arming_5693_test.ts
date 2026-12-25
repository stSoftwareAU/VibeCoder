/**
 * The sweep disarms a fleet-made arming on a base that needs the gated direct
 * merge, and leaves every other arming alone (Issue #5693).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { ensureAutoMergeOnOpenPrs } from "../lib/pr_maintenance.ts";
import {
  _resetBaseProtectionMemo,
  enableAutoMerge,
} from "../lib/pr_auto_merge.ts";
import { _resetMergeQueueMemo } from "../lib/merge_queue_runtime.ts";
import { directMergePr } from "../lib/direct_merge.ts";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import { createLogger } from "../lib/logger.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { _resetGhSpawnRunner, _setGhSpawnRunner } from "../lib/gh_spawn.ts";

const HEAD = "a".repeat(40);

interface Fake {
  base?: string;
  /** Rule types on the base; an Error makes the rules read fail. */
  rules?: string[] | Error;
  strict?: boolean;
  /** Checks named by strict classic protection, which the rules never show. */
  classicStrict?: string[];
  armedBy?: string;
  /** Makes the strictness read fail. */
  strictReadFails?: boolean;
  /** Replaces the answer to the arming read. */
  view?: string | Error;
  disarmFails?: boolean;
  /** Makes only the merge-queue read fail. */
  queueReadFails?: boolean;
  /** While true, every rules read fails; flip it between scans. */
  rulesDown?: boolean;
  /** Labels the listing reports on the PR. */
  labels?: string[];
}

function fake(over: Fake = {}) {
  const {
    base = "main",
    rules = ["required_status_checks"],
    strict = false,
    armedBy = "fleet-bot",
  } = over;
  const state = { armed: true, merged: false };
  let reads = 0;
  const arming = () =>
    state.armed
      ? { mergeMethod: "SQUASH", enabledBy: { login: armedBy } }
      : null;
  const gh = (args: string[]): Promise<string> => {
    const joined = args.join(" ");
    const reply = (text: string) => Promise.resolve(text);
    const fail = (message: string) => Promise.reject(new Error(message));
    if (args[0] === "pr" && args[1] === "list") {
      return reply(JSON.stringify([{
        number: 7,
        title: "A change",
        headRefName: "feature/x",
        baseRefName: base,
        autoMergeRequest: arming(),
        labels: (over.labels ?? []).map((name) => ({ name })),
      }]));
    }
    if (args[1]?.includes("/rules/branches/")) {
      if (rules instanceof Error) return Promise.reject(rules);
      if (over.rulesDown) return fail("HTTP 500 rules");
      // Protection and queue send the same args; only the second is the queue.
      if (over.queueReadFails && joined.includes('join(",")') && ++reads > 1) {
        return fail("HTTP 500 queue");
      }
      if (!args[1].includes("per_page")) return reply(rules.join(","));
      if (over.strictReadFails) return fail("HTTP 500 strictness");
      return reply(JSON.stringify([rules.map((type) => ({
        type,
        parameters: { strict_required_status_checks_policy: strict },
      }))]));
    }
    if (args[1]?.startsWith("repos/o/r/branches/")) {
      return reply(JSON.stringify({
        protection: over.classicStrict
          ? {
            enabled: true,
            required_status_checks: {
              strict: true,
              contexts: over.classicStrict,
              checks: [],
            },
          }
          : null,
      }));
    }
    if (joined.includes("--json autoMergeRequest,baseRefName")) {
      if (over.view instanceof Error) return Promise.reject(over.view);
      return reply(
        over.view ??
          JSON.stringify({
            autoMergeRequest: arming(),
            baseRefName: base,
          }),
      );
    }
    if (args.includes("--disable-auto")) {
      if (over.disarmFails) return fail("HTTP 502 on disarm");
      state.armed = false;
      return reply("");
    }
    if (args[0] === "pr" && args[1] === "merge") {
      if (args.includes("--auto")) state.armed = true;
      else state.merged = true;
      return reply("");
    }
    if (joined.includes("--json reviews")) return reply("[]");
    if (args.includes(".behind_by")) return reply("2");
    if (joined.includes(".default_branch")) return reply("Develop");
    if (joined.includes(".baseRefName")) return reply(base);
    return reply("");
  };
  return { state, gh };
}

async function sweep(
  gh: (args: string[]) => Promise<string>,
  enable?: () => Promise<{ result: string; message: string }>,
) {
  _resetBaseProtectionMemo();
  _resetMergeQueueMemo();
  const attempted: number[] = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  const record = (message: string) => {
    warnings.push(message);
  };
  const result = await ensureAutoMergeOnOpenPrs({
    githubUser: "fleet-bot",
    repos: ["o/r"],
    logger: {
      info: (message: string) => {
        infos.push(message);
      },
      warn: record,
      error: record,
      debug: () => {},
    } as never,
    isRepoAllowed: () => true,
    isAuthorisedCommenter: () => true,
    getRepoConfig: () => "",
    ghCommandFn: gh,
    enableAutoMergeFn: (_repo, prNumber) => {
      attempted.push(prNumber);
      return enable
        ? enable()
        : Promise.resolve({ result: "enabled", message: "OK" });
    },
    handleMergeAttemptFn: () =>
      Promise.resolve({
        disposition: "await_checks" as const,
        branchUpdateRequested: false,
      }),
  });
  assert(result.ok);
  return { attempted, warnings, infos };
}

Deno.test("sweep disarms a fleet arming on a base that needs the gated merge, then attempts it (Issue #5693)", async () => {
  for (
    const over of [
      {},
      { rules: [] },
      { armedBy: "Fleet-Bot" },
      // Strict, but no check is required, so GitHub holds nothing.
      { rules: [], classicStrict: [] },
    ] as Fake[]
  ) {
    const { state, gh } = fake(over);
    const { attempted } = await sweep(gh);
    assertEquals(state.armed, false, JSON.stringify(over));
    assertEquals(attempted, [7], JSON.stringify(over));
  }
});

Deno.test("sweep keeps the arming on a strict, merge-queue or milestone base, and a person's arming (Issue #5693)", async () => {
  for (
    const over of [
      { strict: true },
      { rules: ["required_status_checks", "merge_queue"] },
      { rules: ["merge_queue"] },
      { rules: [], classicStrict: ["gate"] },
      { base: "milestone/foo" },
      { armedBy: "a-human" },
    ] as Fake[]
  ) {
    const { state, gh } = fake(over);
    const { attempted } = await sweep(gh);
    assertEquals(state.armed, true, JSON.stringify(over));
    assertEquals(attempted, [], JSON.stringify(over));
  }
});

Deno.test("sweep keeps the arming when the arming read or the disarm fails, and logs the cause (Issue #5693)", async () => {
  const cases: [Fake, string][] = [
    [{ view: new Error("HTTP 503 view") }, "HTTP 503 view"],
    [{ view: "{}" }, "lacks autoMergeRequest or baseRefName"],
    [{ view: "not json" }, "is not valid JSON"],
    [{ disarmFails: true }, "HTTP 502 on disarm"],
  ];
  for (const [over, cause] of cases) {
    const { state, gh } = fake(over);
    const { attempted, warnings } = await sweep(gh);
    assertEquals(state.armed, true);
    assertEquals(attempted, []);
    assertStringIncludes(warnings.join("\n"), cause);
  }
});

/** The real `enableAutoMerge` over PR 7, its merge gate stubbed to allow. */
function realEnable(gh: (args: string[]) => Promise<string>) {
  return () =>
    enableAutoMerge({
      repo: "o/r",
      prNumber: 7,
      baseRefName: "main",
      headRefName: "feature/x",
      ghCommandFn: gh,
      decideMilestoneBaseFn: () =>
        Promise.resolve({
          decision: "allow" as const,
          reason: "not-milestone-base" as const,
        }),
      directMergeFn: (repo, prNumber, run, _gate, options) =>
        directMergePr(repo, prNumber, run, () =>
          Promise.resolve({
            ok: true,
            value: {
              allowed: true,
              headSha: HEAD,
              headRefName: "feature/x",
              baseRefName: "main",
              headIsSameRepository: true,
            },
          }), options),
    });
}

Deno.test("sweep disarms and does not merge when protection, queue or strictness cannot be read (Issue #5693)", async () => {
  for (
    const over of [
      { rules: new Error("HTTP 500 rules") },
      { strictReadFails: true },
      { queueReadFails: true },
    ] as Fake[]
  ) {
    const { state, gh } = fake(over);
    const { infos } = await sweep(gh, realEnable(gh));
    assertEquals(state, { armed: false, merged: false }, String(infos));
    assertStringIncludes(infos.join("\n"), "could not be shown not to");
  }
});

Deno.test("sweep with the real enableAutoMerge leaves a retargeted behind PR unarmed and unmerged (Issue #5693)", async () => {
  const { state, gh } = fake();
  await sweep(gh, realEnable(gh));
  assertEquals(state, { armed: false, merged: false });
});

/** Run the production `ensureAutoMerge` over one fleet-armed PR. */
async function liveSweep(
  over: Fake,
  live: Record<string, string>,
  betweenScans?: (state: { armed: boolean; merged: boolean }) => void,
) {
  _resetBaseProtectionMemo();
  _resetMergeQueueMemo();
  const { state, gh: inner } = fake(over);
  const gh = (args: string[]): Promise<string> => {
    const joined = args.join(" ");
    if (joined.includes("mergeStateStatus")) {
      return Promise.resolve(JSON.stringify({
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefName: "feature/x",
        headRefOid: HEAD,
        mergeable: "MERGEABLE",
        autoMergeRequest: state.armed ? { mergeMethod: "SQUASH" } : null,
        labels: [],
        ...live,
      }));
    }
    if (args[0] === "api" && args[1] === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            defaultBranchRef: { name: "Develop" },
            pullRequest: {
              headRefName: "feature/x",
              baseRefName: "main",
              autoMergeRequest: null,
              timelineItems: { nodes: [] },
            },
          },
        },
      }));
    }
    return inner(args);
  };
  const workDir = await Deno.makeTempDir({ prefix: "stale-arming-" });
  _setGhSpawnRunner(async (args) => ({
    code: 0,
    success: true,
    stdout: await gh([...args]),
    stderr: "",
  }));
  try {
    const { deps } = await createProductionRunCoreDeps({
      repoDir: workDir,
      workDir,
      githubUser: "fleet-bot",
      logger: createLogger({ write: () => {} }),
      config: {
        ...buildDefaultWorkerConfig(),
        workDir,
        repos: ["o/r"],
        allowedAuthors: ["fleet-bot"],
        fleetPrAuthors: [],
      },
      autoMergeGhCommandFn: gh,
    });
    assert((await deps.ensureAutoMerge!()).ok);
    if (betweenScans) {
      betweenScans(state);
      assert((await deps.ensureAutoMerge!()).ok);
    }
  } finally {
    _resetGhSpawnRunner();
    await Deno.remove(workDir, { recursive: true }).catch(() => undefined);
  }
  return state;
}

const BLOCKED_STATES: Record<string, string>[] = [
  { mergeStateStatus: "BEHIND", reviewDecision: "" },
  { mergeStateStatus: "BLOCKED", reviewDecision: "CHANGES_REQUESTED" },
];

Deno.test("live sweep disarms a fleet arming on a non-strict base, behind or changes-requested (Issue #5693)", async () => {
  for (const live of BLOCKED_STATES) {
    const state = await liveSweep({}, live);
    assertEquals(state, { armed: false, merged: false }, JSON.stringify(live));
  }
});

Deno.test("live sweep leaves a needs-human PR armed on a non-strict base (Issues #5693, #6122)", async () => {
  // The same fixture without the label is disarmed by the test above.
  const state = await liveSweep(
    { labels: ["needs-human"] },
    BLOCKED_STATES[0]!,
  );
  assertEquals(state, { armed: true, merged: false });
});

Deno.test("live sweep keeps the arming on a strict or merge-queue base, whatever rules are visible (Issue #5693)", async () => {
  for (
    const over of [
      { strict: true },
      { rules: [], classicStrict: ["gate"] },
      { rules: ["merge_queue"] },
    ] as Fake[]
  ) {
    for (const live of BLOCKED_STATES) {
      const state = await liveSweep(over, live);
      assertEquals(
        state,
        { armed: true, merged: false },
        JSON.stringify([over, live]),
      );
    }
  }
});

Deno.test("live sweep re-arms a strict base on the scan after a failed rules read (Issue #5693)", async () => {
  const over: Fake = { strict: true, rulesDown: true };
  let afterFirst: { armed: boolean; merged: boolean } | undefined;
  const state = await liveSweep(over, BLOCKED_STATES[0]!, (s) => {
    afterFirst = { ...s };
    over.rulesDown = false;
  });
  assertEquals(afterFirst, { armed: false, merged: false });
  assertEquals(state, { armed: true, merged: false });
});
