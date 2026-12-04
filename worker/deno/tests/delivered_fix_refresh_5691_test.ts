/**
 * Issue #5691: the lanes that ask GitHub for a branch refresh without a clone
 * (merge-block escalation, stall repair, auto-merge sweep, fleet PR babysitter)
 * must check the PR against fixes the base delivered first. An independent PR is refreshed as
 * before; an overlapping or uncheckable PR is held for the branch-update
 * loop's local trial merge. Assertions read the stateful fake GitHub back.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  DeliveredFixRefreshHeld,
  requestDeliveredFixCheckedRefresh,
} from "../lib/delivered_fix_refresh.ts";
import { handleMergeAttempt } from "../lib/merge_block_escalation.ts";
import { BRANCH_UPDATE_LOCK_PREFIX } from "../lib/pr_branch_lock.ts";
import {
  AUTHOR,
  BASE,
  FakeFleet,
  headOf,
  movedHeadOf,
  readyPr,
  REPO,
} from "./support/base_refresh_fleet.ts";
import type { Logger } from "../types.ts";

const PR = 10;

/** What a reader of the PR sees on GitHub: its head, and any lock left on it. */
function observe(fleet: FakeFleet) {
  const pr = fleet.prs.get(PR)!;
  return {
    head: pr.headRefOid,
    locks:
      fleet.comments.filter((row) =>
        row.prNumber === PR && row.body.startsWith(BRANCH_UPDATE_LOCK_PREFIX)
      ).length,
  };
}

/** The base delivered `lib/replay.ts`; the PR branch changed `branchFile`. */
function deliver(fleet: FakeFleet, branchFile: string): void {
  fleet.compareFiles.set(`feature-${PR}...${BASE}`, ["lib/replay.ts"]);
  fleet.compareFiles.set(`${BASE}...feature-${PR}`, [branchFile]);
}

function refresh(gh: (args: string[]) => Promise<string>) {
  return requestDeliveredFixCheckedRefresh({
    repo: REPO,
    prNumber: PR,
    gh,
    authorOptions: { fleetAuthors: [AUTHOR] },
    source: "test-5691",
  });
}

Deno.test("Issue #5691: an overlapping PR's refresh is held and the PR is untouched", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "lib/replay.ts");

  const result = await refresh(fleet.gh);

  assertEquals(result.ok, false);
  if (result.ok) return;
  assertEquals(result.error instanceof DeliveredFixRefreshHeld, true);
  assertStringIncludes(result.error.message, "lib/replay.ts");
  assertStringIncludes(result.error.message, "Issue #5691");
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});

Deno.test("Issue #5691: an independent PR is refreshed as before", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "lib/unrelated_feature.ts");

  const result = await refresh(fleet.gh);

  assertEquals(result.ok, true);
  assertEquals(observe(fleet), { head: movedHeadOf(PR), locks: 0 });
});

Deno.test("Issue #5691: a compare failure holds the refresh as unchecked", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  fleet.compareFiles.set(`feature-${PR}...${BASE}`, new Error("HTTP 502"));

  const result = await refresh(fleet.gh);

  assertEquals(result.ok, false);
  if (result.ok) return;
  assertEquals(result.error instanceof DeliveredFixRefreshHeld, true);
  assertStringIncludes(result.error.message, "could not be checked");
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});

Deno.test("Issue #5691: an unreadable PR holds the refresh", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "lib/unrelated_feature.ts");
  const gh = (args: string[]) =>
    args[0] === "pr" && args[1] === "view"
      ? Promise.reject(new Error("HTTP 500 reading the PR"))
      : fleet.gh(args);

  const result = await refresh(gh);

  assertEquals(result.ok, false);
  if (result.ok) return;
  assertEquals(result.error instanceof DeliveredFixRefreshHeld, true);
  assertStringIncludes(result.error.message, "HTTP 500");
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});

function recordingLogger(warnings: string[]): Logger {
  const noop = () => {};
  return {
    info: noop,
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

// The independent path of the default updater is not driven here because its
// ownership step reads the host's fleet identity (CONFIG_PATH / GITHUB_USER).
// Independent refreshes through requestDeliveredFixCheckedRefresh are covered
// by "an independent PR is refreshed as before" in this file, and by the
// production-lane tests in worker/deno/tests/base_refresh_call_sites_4943_test.ts.
Deno.test("Issue #5691: the merge-block behind_target default holds an overlapping PR", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "lib/replay.ts");
  const warnings: string[] = [];

  const handled = await handleMergeAttempt({
    repo: REPO,
    prNumber: PR,
    outcome: { kind: "behind_target" },
    logger: recordingLogger(warnings),
    ghFn: fleet.gh,
  });

  assertEquals(handled, {
    disposition: "retry",
    branchUpdateRequested: false,
  });
  assertEquals(observe(fleet).head, headOf(PR));
  assertEquals(warnings.length, 1);
  assertStringIncludes(warnings[0]!, "branch refresh is held");
  assertStringIncludes(warnings[0]!, "lib/replay.ts");
});

/** `fleet.gh` with the branch-name read answered by `view` and PUTs counted. */
function branchNamesAnsweredBy(
  fleet: FakeFleet,
  view: Record<string, unknown>,
): { gh: (args: string[]) => Promise<string>; puts: () => number } {
  let puts = 0;
  return {
    gh: (args: string[]) => {
      if (args.includes("PUT")) puts++;
      return args[0] === "pr" && args[1] === "view" &&
          args.at(-1) === "baseRefName,headRefName"
        ? Promise.resolve(JSON.stringify(view))
        : fleet.gh(args);
    },
    puts: () => puts,
  };
}

for (
  const [label, view, field] of [
    ["no head branch name", { baseRefName: BASE }, "headRefName"],
    ["an empty base branch name", {
      baseRefName: "",
      headRefName: `feature-${PR}`,
    }, "baseRefName"],
  ] as const
) {
  Deno.test(`Issue #5691: a PR read with ${label} holds the refresh`, async () => {
    const fleet = new FakeFleet([readyPr(PR)]);
    deliver(fleet, "lib/unrelated_feature.ts");
    const { gh, puts } = branchNamesAnsweredBy(fleet, view);

    const result = await refresh(gh);

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.error instanceof DeliveredFixRefreshHeld, true);
    assertStringIncludes(result.error.message, "branch name was not returned");
    assertStringIncludes(result.error.message, `${field} missing or empty`);
    assertEquals(puts(), 0);
    assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
  });
}

Deno.test("Issue #5691: an independent PR whose head moved since the caller read it is not refreshed", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "lib/unrelated_feature.ts");

  const result = await requestDeliveredFixCheckedRefresh({
    repo: REPO,
    prNumber: PR,
    gh: fleet.gh,
    expectedBase: BASE,
    expectedHead: movedHeadOf(PR),
    sleepFn: () => Promise.resolve(),
    authorOptions: { fleetAuthors: [AUTHOR] },
    source: "test-5691",
  });

  assertEquals(result.ok, false);
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});
