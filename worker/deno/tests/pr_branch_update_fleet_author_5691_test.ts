/**
 * Issue #5691: the lanes without a clone (merge-block escalation, stall
 * repair, the auto-merge sweep and the fleet PR babysitter) hold a PR that
 * overlaps a delivered fix, or whose overlap could not be checked, for the
 * branch-update loop's trial merge. That is only a route if the loop selects
 * the PR. A service-account PR with a plain branch name and no worker marker
 * used to be outside the loop's set, so it was held cycle after cycle.
 *
 * These tests drive the real selector, the real scan and the real executor
 * over a stateful fake GitHub: such a PR is selected, trial-merged after an
 * overlap or a truncated compare, and refreshed once the trial clears.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  type BranchUpdateCandidate,
  executePrBranchUpdates,
  type PrBranchExecutionDeps,
  scanPrBranchUpdates,
  selectBranchUpdatePrs,
} from "../lib/pr_branch_update.ts";
import {
  acquireBranchUpdateLock,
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
import type { DeliveredFixOverlap } from "../lib/delivered_fix_overlap.ts";
import type { Logger, Result } from "../types.ts";

const HOST = "vibe-coder";
const SERVICE_ACCOUNT = "stservice";
const FLEET = [SERVICE_ACCOUNT, "VibeCoderST"];
const noSleep = async () => {};

function makeLogger(infos: string[], warnings: string[]): Logger {
  const noop = () => {};
  return {
    info: (m: string) => {
      infos.push(m);
    },
    warn: (m: string) => {
      warnings.push(m);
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

/** The un-filtered listing shape the selector receives. */
function listing(
  overrides: Partial<BranchUpdateCandidate>,
): BranchUpdateCandidate {
  return {
    number: 7,
    headRefName: "chore/refresh-docs",
    baseRefName: BASE,
    body: "A service-account change with no worker marker.",
    authorLogin: SERVICE_ACCOUNT,
    isCrossRepository: false,
    ...overrides,
  };
}

async function select(
  prs: BranchUpdateCandidate[],
  fleetAuthors?: readonly string[],
): Promise<number[]> {
  const lookups: number[] = [];
  const selected = await selectBranchUpdatePrs({
    repo: REPO,
    prs,
    githubUser: HOST,
    fleetAuthors,
    fetchCommitAuthorLogins: (_repo, prNumber) => {
      lookups.push(prNumber);
      return Promise.resolve([]);
    },
    log: () => {},
  });
  // A fleet author is selected on the cheap checks: no commit lookup.
  assertEquals(lookups, []);
  return selected.map((pr) => pr.number);
}

Deno.test("Issue #5691: a same-repository fleet or service-account PR is selected with no marker and no issue branch", async () => {
  assertEquals(await select([listing({})], FLEET), [7]);
  // Login matching ignores case, as the fleet author checks do everywhere.
  assertEquals(
    await select([listing({ authorLogin: "STService" })], FLEET),
    [7],
  );
});

Deno.test("Issue #5691: the fleet-author door stays closed to forks, unknown ownership, other authors, unsafe refs and an unconfigured fleet", async () => {
  assertEquals(
    await select([listing({ isCrossRepository: true })], FLEET),
    [],
  );
  assertEquals(
    await select([listing({ isCrossRepository: undefined })], FLEET),
    [],
  );
  assertEquals(
    await select([listing({ authorLogin: "someone-else" })], FLEET),
    [],
  );
  assertEquals(
    await select([listing({ headRefName: "--upload-pack=evil" })], FLEET),
    [],
  );
  assertEquals(await select([listing({})], []), []);
  assertEquals(await select([listing({})]), []);
});

/**
 * Select, scan and execute with the production adapters over the fake GitHub.
 * The overlap answer and the trial verdict are the only stubs.
 */
async function runLoop(
  overlap: DeliveredFixOverlap,
  trialClears: boolean,
) {
  const fleet = new FakeFleet([readyPr(7)]);
  const infos: string[] = [];
  const warnings: string[] = [];
  const logger = makeLogger(infos, warnings);
  const scan = await scanPrBranchUpdates({
    repos: [REPO],
    logger,
    isRepoAllowed: () => true,
    getDefaultBranch: async () => BASE,
    listPrs: (repo) =>
      selectBranchUpdatePrs({
        repo,
        prs: [listing({})],
        githubUser: HOST,
        fleetAuthors: FLEET,
        fetchCommitAuthorLogins: () => Promise.resolve([]),
        log: () => {},
      }),
    getBehindBy: async () => 3,
    getMergeableStatus: async () => "MERGEABLE",
    isMergeQueueBase: async () => false,
  });
  if (!scan.ok) throw scan.error;
  const trialled: string[] = [];
  const deps: PrBranchExecutionDeps = {
    workDir: "/tmp/work",
    logger,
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
    deliveredFixOverlap: async () => overlap,
    trialMergeDeliveredFixCheck: async ({ branchName }) => {
      trialled.push(branchName);
      return trialClears
        ? { ok: true }
        : { ok: false, detail: "Delivered-fix guard (Issue #5691): refused" };
    },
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
  };
  const result = await executePrBranchUpdates(scan.value.actions, deps);
  if (!result.ok) throw result.error;
  return {
    actions: scan.value.actions.map((a) => a.prNumber),
    status: result.value.details[0]?.status,
    trialled,
    head: fleet.prs.get(7)!.headRefOid,
    infos,
    warnings,
  };
}

Deno.test("Issue #5691: an overlapping service-account PR outside the worker set is refreshed after a clearing trial merge", async () => {
  const run = await runLoop(
    { status: "overlap", files: ["lib/a.ts"] },
    true,
  );
  assertEquals(run.actions, [7]);
  assertEquals(run.trialled, ["chore/refresh-docs"]);
  assertEquals(run.status, "updated");
  assertEquals(run.head, movedHeadOf(7));
});

Deno.test("Issue #5691: a service-account PR whose compare was truncated (unknown overlap) is trial-merged and refreshed once clear", async () => {
  const run = await runLoop(
    { status: "unknown", detail: "compare list is at GitHub's 300-file limit" },
    true,
  );
  assertEquals(run.trialled, ["chore/refresh-docs"]);
  assertEquals(run.status, "updated");
  assertEquals(run.head, movedHeadOf(7));
  assertStringIncludes(run.warnings.join("\n"), "could not be checked");
});

Deno.test("Issue #5691: a refused trial still holds the service-account PR unrefreshed", async () => {
  const run = await runLoop(
    { status: "overlap", files: ["lib/a.ts"] },
    false,
  );
  assertEquals(run.trialled, ["chore/refresh-docs"]);
  assertEquals(run.head, headOf(7));
  assertEquals(run.status === "updated", false);
});
