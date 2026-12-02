/**
 * Tests for the dependency-landed lookup behind the cross-milestone hold
 * release (Issue #2834).
 *
 * A fake `gh` models just enough of GitHub — the default-branch lookup, the
 * issue's closing-PR GraphQL query, the compare endpoint, `pr list` for
 * merged partial rollups, and the REST pulls listing of a milestone branch
 * (GitHub records no closing reference for a PR merged into one) — to drive
 * `createDependencyLandedLookup` through every landing path. Every answer is
 * routed on the call's arguments.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals } from "@std/assert";
import { createDependencyLandedLookup } from "../lib/dependency_landed.ts";
import { partialRollupMarker } from "../lib/milestone_partial_rollup.ts";

const REPO = "owner/repo";
const SHA1 = "1111111111111111111111111111111111111a11";
const SHA2 = "2222222222222222222222222222222222222b22";
const SHA3 = "3333333333333333333333333333333333333c33";
const SHA4 = "4444444444444444444444444444444444444d44";

interface FakePull {
  number: number;
  head: { ref: string };
  merged_at: string | null;
  merge_commit_sha: string | null;
}

/** A pulls-listing row shaped like the live `repos/<repo>/pulls` payload. */
function milestonePull(
  number: number,
  headRef: string,
  mergedAt: string | null,
  mergeCommitSha: string,
): FakePull {
  return {
    number,
    head: { ref: headRef },
    merged_at: mergedAt,
    merge_commit_sha: mergeCommitSha,
  };
}

interface FakeIssue {
  milestone?: string;
  nodes: Array<
    { merged?: boolean; mergeCommit?: { oid?: string | null } | null }
  >;
}

interface FakeRollupPr {
  number: number;
  headRefName: string;
  headRefOid: string;
  body: string;
  author: { login: string };
}

/** A fake `gh` covering the default-branch, GraphQL, compare and pr-list calls. */
class FakeGh {
  calls: string[][] = [];
  defaultBranch = "main";
  branchFetches = 0;
  throwOnGraphQL = false;
  issues = new Map<number, FakeIssue>();
  /** "target...sha" → compare status ("behind" | "identical" | "ahead" | "diverged"). */
  compareStatus = new Map<string, string>();
  rollupPrs: FakeRollupPr[] = [];
  /** Closed PRs by base branch, as the `repos/<repo>/pulls?base=` listing returns them. */
  milestonePulls = new Map<string, FakePull[]>();

  gh = (args: string[]): Promise<string> => {
    this.calls.push(args);
    if (
      args[0] === "api" && args[1] === `repos/${REPO}` &&
      args.includes("--jq")
    ) {
      this.branchFetches++;
      return Promise.resolve(`${this.defaultBranch}\n`);
    }
    if (args[0] === "api" && args[1] === "graphql") {
      if (this.throwOnGraphQL) return Promise.reject(new Error("boom"));
      const numberArg = args.find((a) => a.startsWith("number="));
      const number = Number(numberArg?.slice("number=".length));
      const issue = this.issues.get(number);
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            issue: {
              milestone: issue?.milestone ? { title: issue.milestone } : null,
              closedByPullRequestsReferences: { nodes: issue?.nodes ?? [] },
            },
          },
        },
      }));
    }
    if (args[0] === "api" && (args[1] ?? "").includes("/compare/")) {
      const key = (args[1] ?? "").split("/compare/")[1] ?? "";
      const status = this.compareStatus.get(key) ?? "diverged";
      return Promise.resolve(`${status}\n`);
    }
    if (args[0] === "pr" && args[1] === "list") {
      const state = args[args.indexOf("--state") + 1];
      const hits = state === "merged" ? this.rollupPrs : [];
      return Promise.resolve(JSON.stringify(hits));
    }
    if (
      args[0] === "api" && (args[1] ?? "").startsWith(`repos/${REPO}/pulls?`)
    ) {
      const base = new URL(`https://api.github.test/${args[1]}`).searchParams
        .get("base") ?? "";
      return Promise.resolve(
        JSON.stringify(this.milestonePulls.get(base) ?? []),
      );
    }
    return Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`));
  };
}

Deno.test("landed via a closing PR merge commit already behind the default branch", async () => {
  const gh = new FakeGh();
  gh.issues.set(10, { nodes: [{ merged: true, mergeCommit: { oid: SHA1 } }] });
  gh.compareStatus.set(`${gh.defaultBranch}...${SHA1}`, "behind");
  const logs: string[] = [];
  const lookup = createDependencyLandedLookup(REPO, gh.defaultBranch, gh.gh, {
    log: (m) => logs.push(m),
  });
  assertEquals(await lookup(10), true);
  assertEquals(logs, []);
});

Deno.test("landed via a closing PR merge commit identical to the default branch", async () => {
  const gh = new FakeGh();
  gh.issues.set(20, { nodes: [{ merged: true, mergeCommit: { oid: SHA1 } }] });
  gh.compareStatus.set(`${gh.defaultBranch}...${SHA1}`, "identical");
  const lookup = createDependencyLandedLookup(REPO, gh.defaultBranch, gh.gh);
  assertEquals(await lookup(20), true);
});

Deno.test("landed via a merged partial-rollup head when the closing PR itself has not reached default", async () => {
  const gh = new FakeGh();
  gh.issues.set(30, {
    milestone: "Foundation",
    nodes: [{ merged: true, mergeCommit: { oid: SHA1 } }],
  });
  // The closing PR's own merge commit has diverged from the default branch —
  // not itself landed there.
  gh.compareStatus.set(`${gh.defaultBranch}...${SHA1}`, "diverged");
  gh.rollupPrs.push({
    number: 900,
    headRefName: "partial-rollup/foundation-abc1234",
    headRefOid: SHA2,
    body: partialRollupMarker("Foundation"),
    author: { login: "bot" },
  });
  // But the closing PR's merge commit *is* an ancestor of the (squash-merged)
  // partial-rollup head — landed via the rollup, checked with the head as
  // the compare target.
  gh.compareStatus.set(`${SHA2}...${SHA1}`, "behind");
  const lookup = createDependencyLandedLookup(REPO, gh.defaultBranch, gh.gh, {
    rollupLookup: { authorOptions: { fleetAuthors: ["bot"] }, log: () => {} },
  });
  assertEquals(await lookup(30), true);
  assertEquals(
    gh.calls.some((a) =>
      a[0] === "api" && a[1] === `repos/${REPO}/compare/${SHA2}...${SHA1}`
    ),
    true,
  );
});

Deno.test("not landed — every signal diverged or ahead of default", async () => {
  const gh = new FakeGh();
  gh.issues.set(40, { nodes: [{ merged: true, mergeCommit: { oid: SHA1 } }] });
  gh.compareStatus.set(`${gh.defaultBranch}...${SHA1}`, "ahead");
  const lookup = createDependencyLandedLookup(REPO, gh.defaultBranch, gh.gh);
  assertEquals(await lookup(40), false);
});

Deno.test("a gh failure fails safe — not landed, and the failure is logged", async () => {
  const gh = new FakeGh();
  gh.throwOnGraphQL = true;
  const logs: string[] = [];
  const lookup = createDependencyLandedLookup(REPO, gh.defaultBranch, gh.gh, {
    log: (m) => logs.push(m),
  });
  assertEquals(await lookup(50), false);
  assertEquals(logs.length, 1);
});

Deno.test("an unmerged closing PR or a missing merge commit is not treated as landed", async () => {
  const gh = new FakeGh();
  gh.issues.set(60, {
    nodes: [
      { merged: false, mergeCommit: { oid: SHA1 } },
      { merged: true, mergeCommit: null },
    ],
  });
  const logs: string[] = [];
  const lookup = createDependencyLandedLookup(REPO, gh.defaultBranch, gh.gh, {
    log: (m) => logs.push(m),
  });
  assertEquals(await lookup(60), false);
  assertEquals(logs.length, 1);
  // Neither node yields a usable SHA, so there is nothing to check ancestry
  // for — no compare call and no rollup (pr list) lookup is ever issued.
  assertEquals(gh.calls.some((a) => (a[1] ?? "").includes("/compare/")), false);
  assertEquals(gh.calls.some((a) => a[0] === "pr" && a[1] === "list"), false);
});

Deno.test("results are memoised — the second lookup issues no further gh calls", async () => {
  const gh = new FakeGh();
  gh.issues.set(70, { nodes: [{ merged: true, mergeCommit: { oid: SHA1 } }] });
  gh.compareStatus.set(`${gh.defaultBranch}...${SHA1}`, "behind");
  const lookup = createDependencyLandedLookup(REPO, gh.defaultBranch, gh.gh);
  assertEquals(await lookup(70), true);
  const callsAfterFirst = gh.calls.length;
  assertEquals(await lookup(70), true);
  assertEquals(gh.calls.length, callsAfterFirst);
});

Deno.test("a lazily resolved default branch is fetched once across two issues", async () => {
  const gh = new FakeGh();
  gh.issues.set(80, { nodes: [{ merged: true, mergeCommit: { oid: SHA1 } }] });
  gh.compareStatus.set(`${gh.defaultBranch}...${SHA1}`, "behind");
  gh.issues.set(81, { nodes: [{ merged: true, mergeCommit: { oid: SHA2 } }] });
  gh.compareStatus.set(`${gh.defaultBranch}...${SHA2}`, "identical");
  const lookup = createDependencyLandedLookup(REPO, undefined, gh.gh);
  assertEquals(await lookup(80), true);
  assertEquals(await lookup(81), true);
  assertEquals(gh.branchFetches, 1);
});

// ---------------------------------------------------------------------------
// Milestone-branch merges (GitHub records no closing reference for these)
// ---------------------------------------------------------------------------

const MILESTONE_TITLE = "Stale human handoff wording";
const MILESTONE_BRANCH = "milestone/stale-human-handoff-wording";
/** Milestone-branch PRs for issue 90, plus two that are not issue 90's. */
function milestonePullsFor90(): FakePull[] {
  return [
    milestonePull(
      5527,
      "issue-90-stale-human-handoff-wording",
      "2026-11-24T15:18:11Z",
      SHA1,
    ),
    milestonePull(
      5528,
      "sync/milestone-stale-human-handoff-wording",
      "2026-11-24T15:20:00Z",
      SHA3,
    ),
    // `issue-907-…` shares the prefix `issue-90` but is a different issue.
    milestonePull(
      5529,
      "issue-907-another-issue",
      "2026-11-24T15:25:00Z",
      SHA4,
    ),
  ];
}

/** A fake whose merged partial rollup head is SHA2. */
function ghWithRollup(): FakeGh {
  const gh = new FakeGh();
  gh.issues.set(90, { milestone: MILESTONE_TITLE, nodes: [] });
  gh.milestonePulls.set(MILESTONE_BRANCH, milestonePullsFor90());
  gh.rollupPrs.push({
    number: 900,
    headRefName: "partial-rollup/stale-human-handoff-wording-abc1234",
    headRefOid: SHA2,
    body: partialRollupMarker(MILESTONE_TITLE),
    author: { login: "bot" },
  });
  return gh;
}

Deno.test("landed via a milestone-branch PR with no closing reference once a merged partial rollup contains it", async () => {
  const gh = ghWithRollup();
  // The issue's own milestone-branch merge commit is in the merged rollup.
  gh.compareStatus.set(`${SHA2}...${SHA1}`, "behind");
  const lookup = createDependencyLandedLookup(REPO, gh.defaultBranch, gh.gh, {
    rollupLookup: { authorOptions: { fleetAuthors: ["bot"] }, log: () => {} },
  });
  assertEquals(await lookup(90), true);
});

Deno.test("another issue's milestone-branch PR in the rollup does not land this issue", async () => {
  const gh = ghWithRollup();
  // Only the sync PR and the `issue-907-…` PR are contained in the rollup and
  // on the default branch; issue 90's own merge commit is in neither.
  for (const sha of [SHA3, SHA4]) {
    gh.compareStatus.set(`${SHA2}...${sha}`, "behind");
    gh.compareStatus.set(`${gh.defaultBranch}...${sha}`, "behind");
  }
  const lookup = createDependencyLandedLookup(REPO, gh.defaultBranch, gh.gh, {
    rollupLookup: { authorOptions: { fleetAuthors: ["bot"] }, log: () => {} },
  });
  assertEquals(await lookup(90), false);
});

Deno.test("held when the milestone-branch PR is not yet in any merged partial rollup", async () => {
  const gh = new FakeGh();
  gh.issues.set(92, { milestone: MILESTONE_TITLE, nodes: [] });
  gh.milestonePulls.set(MILESTONE_BRANCH, [
    milestonePull(
      5531,
      "issue-92-stale-human-handoff-wording",
      "2026-11-24T15:18:11Z",
      SHA1,
    ),
  ]);
  gh.compareStatus.set(`${gh.defaultBranch}...${SHA1}`, "diverged");
  const lookup = createDependencyLandedLookup(REPO, gh.defaultBranch, gh.gh, {
    rollupLookup: { authorOptions: { fleetAuthors: ["bot"] }, log: () => {} },
  });
  assertEquals(await lookup(92), false);
});

Deno.test("a closed-unmerged PR on the milestone branch never lands the issue", async () => {
  const gh = new FakeGh();
  gh.issues.set(91, { milestone: MILESTONE_TITLE, nodes: [] });
  // A closed-unmerged PR still carries a test-merge commit SHA, so `merged_at`
  // is what makes it a real merge. Its SHA is on the default branch, so only
  // `merged_at` keeps the issue held.
  gh.milestonePulls.set(MILESTONE_BRANCH, [
    milestonePull(5530, "issue-91-stale-human-handoff-wording", null, SHA1),
  ]);
  gh.compareStatus.set(`${gh.defaultBranch}...${SHA1}`, "behind");
  const logs: string[] = [];
  const lookup = createDependencyLandedLookup(REPO, gh.defaultBranch, gh.gh, {
    log: (m) => logs.push(m),
  });
  assertEquals(await lookup(91), false);
  assertEquals(logs, [
    `dependency_landed: ${REPO}#91 not treated as landed — no merged ` +
    "closing PR or merged milestone-branch PR with a merge commit",
  ]);
});
