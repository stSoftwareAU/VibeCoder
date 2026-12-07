/**
 * Issue #5691: the lanes that ask GitHub for a branch refresh without a clone
 * (merge-block escalation, stall repair, auto-merge sweep, fleet PR babysitter)
 * must check the PR against fixes the base delivered first. An independent PR
 * (one side changed only paths the guard never reads) is refreshed as before;
 * an overlapping, shared-code or uncheckable PR is held for the branch-update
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
  BASE_SHA,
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
  fleet.compareFiles.set(`${headOf(PR)}...${BASE}`, ["lib/replay.ts"]);
  fleet.compareFiles.set(`${BASE}...${headOf(PR)}`, [branchFile]);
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
  deliver(fleet, "docs/notes.md");

  const result = await refresh(fleet.gh);

  assertEquals(result.ok, true);
  assertEquals(observe(fleet), { head: movedHeadOf(PR), locks: 0 });
});

Deno.test("Issue #5691: a PR that changes code under a different file name is held, with no refresh", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  // The base delivered lib/replay.ts; the PR changed a differently named file.
  deliver(fleet, "lib/budget_consumer.ts");
  let puts = 0;
  const gh = (args: string[]) => {
    if (args.includes("PUT")) puts++;
    return fleet.gh(args);
  };

  const result = await refresh(gh);

  assertEquals(result.ok, false);
  if (result.ok) return;
  assertEquals(result.error instanceof DeliveredFixRefreshHeld, true);
  assertStringIncludes(
    result.error.message,
    "a stale consumer can sit in a differently named file",
  );
  assertEquals(puts, 0);
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});

Deno.test("Issue #5691: a compare failure holds the refresh as unchecked", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  fleet.compareFiles.set(`${headOf(PR)}...${BASE}`, new Error("HTTP 502"));

  const result = await refresh(fleet.gh);

  assertEquals(result.ok, false);
  if (result.ok) return;
  assertEquals(result.error instanceof DeliveredFixRefreshHeld, true);
  assertStringIncludes(result.error.message, "could not be checked");
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});

Deno.test("Issue #5691: an unreadable PR holds the refresh", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "docs/notes.md");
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
          args.at(-1) === "baseRefName,headRefName,headRefOid"
        ? Promise.resolve(JSON.stringify(view))
        : fleet.gh(args);
    },
    puts: () => puts,
  };
}

for (
  const [label, view, field] of [
    ["no head branch name", {
      baseRefName: BASE,
      headRefOid: headOf(PR),
    }, "headRefName"],
    ["an empty base branch name", {
      baseRefName: "",
      headRefName: `feature-${PR}`,
      headRefOid: headOf(PR),
    }, "baseRefName"],
    ["no head commit", {
      baseRefName: BASE,
      headRefName: `feature-${PR}`,
    }, "headRefOid"],
  ] as const
) {
  Deno.test(`Issue #5691: a PR read with ${label} holds the refresh`, async () => {
    const fleet = new FakeFleet([readyPr(PR)]);
    deliver(fleet, "docs/notes.md");
    const { gh, puts } = branchNamesAnsweredBy(fleet, view);

    const result = await refresh(gh);

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.error instanceof DeliveredFixRefreshHeld, true);
    assertStringIncludes(result.error.message, "head commit was not returned");
    assertStringIncludes(result.error.message, `${field} missing or empty`);
    assertEquals(puts(), 0);
    assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
  });
}

Deno.test("Issue #5691: an independent PR whose head moved since the caller read it is not refreshed", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "docs/notes.md");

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

Deno.test("Issue #5691: a head pushed after the overlap check is not refreshed unchecked", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  // Head A is independent of the base's delivered fix; the overlapping head B
  // replaces it before the shared updater's first live read.
  deliver(fleet, "docs/notes.md");
  fleet.moveHead = { prNumber: PR, atLiveRead: 1, to: movedHeadOf(PR) };
  let puts = 0;
  const gh = (args: string[]) => {
    if (args.includes("PUT")) puts++;
    return fleet.gh(args);
  };

  // No caller expectedHead, as the stall-repair and sweep callers pass none.
  const result = await refresh(gh);

  assertEquals(result.ok, false);
  if (result.ok) return;
  assertStringIncludes(result.error.message, "base or head changed");
  assertEquals(puts, 0);
  assertEquals(observe(fleet), { head: movedHeadOf(PR), locks: 0 });

  // The next pass checks the new head afresh and holds it as overlapping.
  fleet.compareFiles.set(`${movedHeadOf(PR)}...${BASE}`, ["lib/replay.ts"]);
  fleet.compareFiles.set(`${BASE}...${movedHeadOf(PR)}`, ["lib/replay.ts"]);
  const next = await refresh(gh);
  assertEquals(next.ok, false);
  if (next.ok) return;
  assertEquals(next.error instanceof DeliveredFixRefreshHeld, true);
  assertEquals(puts, 0);
});

Deno.test("Issue #5691: a caller expectedHead that differs from the checked head is refused before any compare", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "docs/notes.md");
  let compares = 0;
  const gh = (args: string[]) => {
    if (args[1]?.includes("/compare/")) compares++;
    return fleet.gh(args);
  };

  const result = await requestDeliveredFixCheckedRefresh({
    repo: REPO,
    prNumber: PR,
    gh,
    expectedHead: movedHeadOf(PR),
    authorOptions: { fleetAuthors: [AUTHOR] },
    source: "test-5691",
  });

  assertEquals(result.ok, false);
  if (result.ok) return;
  assertStringIncludes(
    result.error.message,
    "PR base or head changed before the delivered-fix check",
  );
  assertEquals(compares, 0);
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});

Deno.test("Issue #5691: a PR retargeted after the overlap check is not refreshed unchecked", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "docs/notes.md");
  const release = "release";
  fleet.compareFiles.set(`${headOf(PR)}...${release}`, ["lib/replay.ts"]);
  fleet.compareFiles.set(`${release}...${headOf(PR)}`, ["lib/replay.ts"]);
  let puts = 0;
  const gh = (args: string[]) => {
    if (args.includes("PUT")) puts++;
    if (
      args[0] === "pr" && args[1] === "view" &&
      args.at(-1)?.includes("isDraft") &&
      fleet.baseRefName === BASE
    ) {
      fleet.baseRefName = release;
      fleet.baseSha = "f".repeat(40);
    }
    return fleet.gh(args);
  };

  // No caller expectedBase, as in the merge-block escalation lane.
  const result = await refresh(gh);
  assertEquals(result.ok, false);
  if (result.ok) return;
  assertStringIncludes(result.error.message, "base or head changed");
  assertEquals(fleet.baseRefName, release);
  assertEquals(puts, 0);
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });

  // A fresh pass checks the new base and holds the overlapping PR.
  const next = await refresh(gh);
  assertEquals(next.ok, false);
  if (next.ok) return;
  assertEquals(next.error instanceof DeliveredFixRefreshHeld, true);
  assertStringIncludes(next.error.message, "lib/replay.ts");
  assertEquals(puts, 0);
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});

Deno.test("Issue #5691: a caller expectedBase that differs from the checked base is refused before any compare", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "docs/notes.md");
  let compares = 0;
  const gh = (args: string[]) => {
    if (args[1]?.includes("/compare/")) compares++;
    return fleet.gh(args);
  };

  const result = await requestDeliveredFixCheckedRefresh({
    repo: REPO,
    prNumber: PR,
    gh,
    expectedBase: "release",
    authorOptions: { fleetAuthors: [AUTHOR] },
    source: "test-5691",
  });

  assertEquals(result.ok, false);
  if (result.ok) return;
  assertStringIncludes(
    result.error.message,
    "PR base or head changed before the delivered-fix check",
  );
  assertEquals(compares, 0);
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});

// A fix delivered to the base while the trial runs must not reach the
// server-side refresh unchecked: the comparison, the trial and the refresh are
// all pinned to the base commit the check cleared.
const ADVANCED_BASE_SHA = "e".repeat(40);

async function refreshWithTrial(
  fleet: FakeFleet,
  trialMerge: (baseSha: string) => void,
  gh = fleet.gh,
) {
  const baseSeenByTrial: string[] = [];
  const result = await requestDeliveredFixCheckedRefresh({
    repo: REPO,
    prNumber: PR,
    gh,
    authorOptions: { fleetAuthors: [AUTHOR] },
    source: "test-5691",
    trialMerge: (_head, _base, _headSha, baseSha) => {
      baseSeenByTrial.push(baseSha);
      trialMerge(baseSha);
      return Promise.resolve({ ok: true });
    },
  });
  return { result, baseSeenByTrial };
}

Deno.test("Issue #5691: a trial that clears the stable base is followed by the refresh, pinned to that base", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "lib/replay.ts");
  const { result, baseSeenByTrial } = await refreshWithTrial(fleet, () => {});

  assertEquals(result.ok, true);
  assertEquals(baseSeenByTrial, [BASE_SHA]);
  assertEquals(observe(fleet), { head: movedHeadOf(PR), locks: 0 });
  // The refreshed head's base parent is the base the trial cleared.
  assertEquals(fleet.parents.get(movedHeadOf(PR)), [headOf(PR), BASE_SHA]);
});

Deno.test("Issue #5691: a base that advances during the trial is refused before the update-branch request", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "lib/replay.ts");
  const { result, baseSeenByTrial } = await refreshWithTrial(fleet, () => {
    // The base delivers a fix and GitHub regenerates the PR's test merge on it.
    fleet.baseSha = ADVANCED_BASE_SHA;
  });

  assertEquals(baseSeenByTrial, [BASE_SHA]);
  assertEquals(result.ok, false);
  if (result.ok) return;
  assertStringIncludes(result.error.message, "base moved since");
  assertStringIncludes(result.error.message, BASE_SHA);
  assertStringIncludes(result.error.message, ADVANCED_BASE_SHA);
  assertEquals(fleet.parents.size, 0);
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});

Deno.test("Issue #5691: a non-strict base that advances during the trial is refused before the update-branch request", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  fleet.strict = false;
  deliver(fleet, "lib/replay.ts");
  const { result } = await refreshWithTrial(fleet, () => {
    fleet.baseSha = ADVANCED_BASE_SHA;
  });

  assertEquals(result.ok, false);
  if (result.ok) return;
  assertStringIncludes(result.error.message, "base moved since");
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});

Deno.test("Issue #5691: an unreadable base commit holds the refresh as unchecked and retryable", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "docs/notes.md");
  const gh = (args: string[]) =>
    args[1]?.includes("/branches/") && !args[1].includes("/rules/")
      ? Promise.reject(new Error("HTTP 502 reading the base"))
      : fleet.gh(args);

  const result = await refresh(gh);

  assertEquals(result.ok, false);
  if (result.ok) return;
  assertEquals(result.error instanceof DeliveredFixRefreshHeld, true);
  assertEquals((result.error as DeliveredFixRefreshHeld).retryable, true);
  assertStringIncludes(result.error.message, "base commit unreadable");
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });
});

Deno.test("Issue #5691: a lagging test merge cannot authorise an advanced live base", async () => {
  const fleet = new FakeFleet([readyPr(PR)]);
  deliver(fleet, "lib/replay.ts");
  const gh = (args: string[]) => {
    const endpoint = args[1] ?? "";
    if (endpoint.includes("/git/commits/")) {
      return Promise.resolve(JSON.stringify({
        parents: [{ sha: BASE_SHA }, { sha: headOf(PR) }],
      }));
    }
    if (endpoint.endsWith(`/compare/${ADVANCED_BASE_SHA}...${BASE_SHA}`)) {
      return Promise.resolve(JSON.stringify({ status: "behind" }));
    }
    return fleet.gh(args);
  };
  const first = await refreshWithTrial(fleet, () => {
    fleet.baseSha = ADVANCED_BASE_SHA;
  }, gh);
  assertEquals(first.baseSeenByTrial, [BASE_SHA]);
  assertEquals(first.result.ok, false);
  assertEquals(fleet.parents.size, 0);
  assertEquals(observe(fleet), { head: headOf(PR), locks: 0 });

  const next = await refreshWithTrial(fleet, () => {});
  assertEquals(next.baseSeenByTrial, [ADVANCED_BASE_SHA]);
  assertEquals(next.result.ok, true);
  assertEquals(fleet.parents.get(movedHeadOf(PR)), [
    headOf(PR),
    ADVANCED_BASE_SHA,
  ]);
});
