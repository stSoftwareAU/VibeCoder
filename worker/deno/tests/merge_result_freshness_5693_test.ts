/**
 * Merge-result freshness for the direct-merge path (Issue #5693).
 *
 * `enforcePreMergeRequirements` reads CI and the behind count, and the merge
 * follows a few round trips later. `--match-head-commit` pins only the head, so
 * a base that advanced inside that window would have the validated head
 * squashed onto a tip nobody checked. `directMergePr` therefore rechecks, by
 * the gated head SHA, that the head still contains the base tip, and fails
 * closed when it cannot tell.
 *
 * The fake repository answers the compare call from state (how far the base has
 * advanced since each PR was gated), never by echoing a fixed reply.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  directMergePr,
  enforcePreMergeRequirements,
  type PreMergeGateFn,
} from "../lib/direct_merge.ts";
import type { PrReview } from "../lib/default_branch_approval.ts";

const REPO = "owner/repo";
const SLUG = "widgets";
const MILESTONE_BASE = `milestone/${SLUG}`;
const HEAD_MOVED =
  "GraphQL: Head branch was modified. Review and try the merge again.";

interface FakePr {
  number: number;
  base: string;
  head: string;
  sha: string;
  /** Base advances that had already happened when CI was read for this head. */
  gatedAtAdvance: number;
}

interface FakeRepo {
  prs: FakePr[];
  /** How many times the base tip has moved. */
  baseAdvances: number;
  compareCalls: string[];
  mergeCalls: string[][];
  calls: string[][];
  /** Overrides the compare answer (to model unreadable evidence). */
  compareOverride?: () => Promise<string>;
  /** Makes the merge call throw. */
  mergeError?: string;
  gh: (args: string[]) => Promise<string>;
}

function createRepo(prs: FakePr[]): FakeRepo {
  const repo: FakeRepo = {
    prs,
    baseAdvances: 0,
    compareCalls: [],
    mergeCalls: [],
    calls: [],
    gh: (args) => {
      repo.calls.push(args);
      const joined = args.join(" ");
      if (args[0] === "pr" && args[1] === "view") {
        const pr = repo.prs.find((p) => String(p.number) === args[2]);
        return Promise.resolve(pr?.base ?? "");
      }
      if (joined.includes("default_branch")) return Promise.resolve("main");
      if (args[0] === "api" && args[1]?.includes("/compare/")) {
        repo.compareCalls.push(args[1]);
        if (repo.compareOverride) return repo.compareOverride();
        const sha = args[1].split("...")[1];
        const pr = repo.prs.find((p) => p.sha === sha);
        if (!pr) return Promise.reject(new Error("HTTP 404: unknown sha"));
        return Promise.resolve(String(repo.baseAdvances - pr.gatedAtAdvance));
      }
      if (args[0] === "pr" && args[1] === "merge") {
        repo.mergeCalls.push(args);
        if (repo.mergeError) return Promise.reject(new Error(repo.mergeError));
        // A merged PR becomes the new base tip.
        repo.baseAdvances++;
        return Promise.resolve("Merged");
      }
      return Promise.reject(new Error(`Unexpected gh command: ${joined}`));
    },
  };
  return repo;
}

/** Gate stub: allowed, with the PR's gated SHA and refs. */
function gateFor(repo: FakeRepo): PreMergeGateFn {
  return (_r, prNumber) => {
    const pr = repo.prs.find((p) => p.number === prNumber)!;
    pr.gatedAtAdvance = repo.baseAdvances;
    return Promise.resolve({
      ok: true,
      value: {
        allowed: true,
        headSha: pr.sha,
        headRefName: pr.head,
        baseRefName: pr.base,
        headIsSameRepository: true,
      },
    });
  };
}

const sha = (c: string) => c.repeat(40);

function plainPr(n: number, c: string): FakePr {
  return {
    number: n,
    base: MILESTONE_BASE,
    head: `issue-${n}-thing`,
    sha: sha(c),
    gatedAtAdvance: 0,
  };
}

Deno.test("freshness - target advancing after green CI defers behind_target with no merge", async () => {
  const repo = createRepo([plainPr(1, "a")]);
  const baseGate = gateFor(repo);
  // The base advances after the gate has run, before the merge call.
  const gate: PreMergeGateFn = async (...a) => {
    const out = await baseGate(...a);
    repo.baseAdvances++;
    return out;
  };

  const result = await directMergePr(REPO, 1, repo.gh, gate);

  assertEquals(result, {
    ok: true,
    value: { merged: false, blocked: "behind_target" },
  });
  assertEquals(repo.mergeCalls.length, 0);
});

Deno.test("freshness - concurrent merges: the second PR defers once the first advances the base", async () => {
  const repo = createRepo([plainPr(1, "a"), plainPr(2, "b")]);
  // Both PRs were gated green against the same base tip (advance 0) before
  // either merges, so this gate leaves gatedAtAdvance untouched.
  const frozenGate: PreMergeGateFn = (_r, n) => {
    const pr = repo.prs.find((p) => p.number === n)!;
    return Promise.resolve({
      ok: true,
      value: {
        allowed: true,
        headSha: pr.sha,
        headRefName: pr.head,
        baseRefName: pr.base,
        headIsSameRepository: true,
      },
    });
  };

  const a = await directMergePr(REPO, 1, repo.gh, frozenGate);
  const b = await directMergePr(REPO, 2, repo.gh, frozenGate);

  assertEquals(a, { ok: true, value: { merged: true } });
  assertEquals(b, {
    ok: true,
    value: { merged: false, blocked: "behind_target" },
  });
  assertEquals(repo.mergeCalls.length, 1);
});

Deno.test("freshness - unreadable evidence fails closed, readable zero merges", async () => {
  for (
    const [label, answer, expected] of [
      ["empty", () => Promise.resolve(""), "returned no behind_by"],
      [
        "thrown",
        () => Promise.reject(new Error("HTTP 502: Bad Gateway")),
        "HTTP 502",
      ],
    ] as const
  ) {
    const repo = createRepo([plainPr(1, "a")]);
    repo.compareOverride = answer;
    const result = await directMergePr(REPO, 1, repo.gh, gateFor(repo));
    assertEquals(result.ok, false, label);
    if (!result.ok) {
      assertStringIncludes(result.error.message, expected);
      assertStringIncludes(result.error.message, "5693");
    }
    assertEquals(repo.mergeCalls.length, 0, label);
  }

  const control = createRepo([plainPr(1, "a")]);
  control.compareOverride = () => Promise.resolve("0");
  const ok = await directMergePr(REPO, 1, control.gh, gateFor(control));
  assertEquals(ok, { ok: true, value: { merged: true } });
  assertEquals(control.mergeCalls.length, 1);
});

Deno.test("freshness - a missing base name refuses the merge", async () => {
  const repo = createRepo([plainPr(1, "a")]);
  const gate: PreMergeGateFn = () =>
    Promise.resolve({
      ok: true,
      value: { allowed: true, headSha: sha("a"), headRefName: "issue-1-thing" },
    });
  const result = await directMergePr(REPO, 1, repo.gh, gate);
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(
      result.error.message,
      "did not report the base branch",
    );
  }
  assertEquals(repo.mergeCalls.length, 0);
});

Deno.test("freshness - stale check after repair: a moved head defers head_moved, merge pinned to the gated SHA", async () => {
  const repo = createRepo([plainPr(1, "a")]);
  repo.mergeError = HEAD_MOVED;

  const result = await directMergePr(REPO, 1, repo.gh, gateFor(repo));

  assertEquals(result, {
    ok: true,
    value: { merged: false, blocked: "head_moved" },
  });
  assertEquals(repo.mergeCalls.length, 1);
  const argv = repo.mergeCalls[0] ?? [];
  assertEquals(argv[argv.indexOf("--match-head-commit") + 1], sha("a"));
});

Deno.test("freshness - unchanged result merges with the policy's method", async () => {
  const syncPr: FakePr = {
    number: 2,
    base: MILESTONE_BASE,
    head: `sync/milestone-${SLUG}`,
    sha: sha("b"),
    gatedAtAdvance: 0,
  };
  for (
    const [pr, flag] of [[plainPr(1, "a"), "--squash"], [
      syncPr,
      "--merge",
    ]] as const
  ) {
    const repo = createRepo([pr]);
    const result = await directMergePr(
      REPO,
      pr.number,
      repo.gh,
      gateFor(repo),
    );

    assertEquals(result, { ok: true, value: { merged: true } }, pr.head);
    assertEquals(repo.mergeCalls.length, 1);
    assertEquals((repo.mergeCalls[0] ?? []).includes(flag), true, pr.head);
  }
});

Deno.test("freshness - rollup into the default branch is rechecked too", async () => {
  const rollup = (): FakePr => ({
    number: 3,
    base: "main",
    head: `milestone/${SLUG}`,
    sha: sha("c"),
    gatedAtAdvance: 0,
  });
  const options = {
    approvedDefaultBranch: {
      fleetAuthors: ["fleet-bot"],
      fetchReviewsFn: () =>
        Promise.resolve([
          { author: "human", state: "APPROVED", commitOid: sha("c") },
        ]),
    },
    isBaseMergeQueuedFn: () => Promise.resolve(false),
  };

  const advanced = createRepo([rollup()]);
  const baseGate = gateFor(advanced);
  const gate: PreMergeGateFn = async (...a) => {
    const out = await baseGate(...a);
    advanced.baseAdvances++;
    return out;
  };
  const deferred = await directMergePr(REPO, 3, advanced.gh, gate, options);
  assertEquals(deferred, {
    ok: true,
    value: { merged: false, blocked: "behind_target" },
  });
  assertEquals(advanced.mergeCalls.length, 0);

  const level = createRepo([rollup()]);
  const merged = await directMergePr(
    REPO,
    3,
    level.gh,
    gateFor(level),
    options,
  );
  assertEquals(merged, { ok: true, value: { merged: true } });
  assertEquals(level.mergeCalls.length, 1);
});

Deno.test("freshness - stale review after repair: an approval of the old head no longer lands the default-branch PR", async () => {
  const oldSha = sha("1");
  const newSha = sha("2");
  const repo = createRepo([{
    number: 4,
    base: "main",
    head: "issue-4-thing",
    sha: newSha,
    gatedAtAdvance: 0,
  }]);
  let reviews: PrReview[] = [
    {
      author: "human",
      state: "APPROVED",
      submittedAt: "2026-12-12T10:00:00Z",
      commitOid: oldSha,
    },
  ];
  const options = {
    approvedDefaultBranch: {
      fleetAuthors: ["fleet-bot"],
      fetchReviewsFn: () => Promise.resolve(reviews),
    },
    isBaseMergeQueuedFn: () => Promise.resolve(false),
  };

  const held = await directMergePr(REPO, 4, repo.gh, gateFor(repo), options);
  assertEquals(held, {
    ok: true,
    value: { merged: false, blocked: "default_branch_unapproved" },
  });
  assertEquals(repo.mergeCalls.length, 0);

  // The reviewer approves again, this time at the repaired head.
  reviews = [
    ...reviews,
    {
      author: "human",
      state: "APPROVED",
      submittedAt: "2026-12-12T11:00:00Z",
      commitOid: newSha,
    },
  ];
  const landed = await directMergePr(REPO, 4, repo.gh, gateFor(repo), options);
  assertEquals(landed, { ok: true, value: { merged: true } });
  assertEquals(repo.mergeCalls.length, 1);
  const argv = repo.mergeCalls[0] ?? [];
  assertEquals(argv[argv.indexOf("--match-head-commit") + 1], newSha);
});

/**
 * A gh fake the REAL gate (`enforcePreMergeRequirements`) can read end to end.
 * Check runs are answered from state, keyed by the commit asked about, so a
 * check on any other commit than the rollup head is never seen.
 */
function createRollupGateRepo(state: {
  headSha: string;
  /** Check-run conclusion per commit SHA. */
  conclusions: Record<string, string>;
  /** How far the rollup head is behind the base tip. */
  behindBy: number;
}) {
  const mergeCalls: string[][] = [];
  const head = `milestone/${SLUG}`;
  const gh = (args: string[]): Promise<string> => {
    const joined = args.join(" ");
    if (args[0] === "pr" && args[1] === "merge") {
      mergeCalls.push(args);
      return Promise.resolve("Merged");
    }
    if (joined.includes("default_branch")) return Promise.resolve("main");
    if (args[0] === "pr" && args[1] === "view") {
      const json = args[args.indexOf("--json") + 1];
      if (json === "baseRefName") return Promise.resolve("main");
      if (json === "headRefOid") {
        return Promise.resolve(JSON.stringify({ headRefOid: state.headSha }));
      }
      if (json === "headRefOid,commits") {
        return Promise.resolve(JSON.stringify({
          headSha: state.headSha,
          committedDate: "2026-01-01T00:00:00Z",
        }));
      }
      if (json === "baseRefName,headRefName,isCrossRepository") {
        return Promise.resolve(JSON.stringify({
          baseRefName: "main",
          headRefName: head,
          isCrossRepository: false,
        }));
      }
    }
    if (args[0] === "api" && args[1] === "graphql") {
      // The rollup read is unavailable, so the gate falls back to REST; only
      // the branch-state query (which asks for `compare`) is answered.
      if (!joined.includes("compare(")) {
        return Promise.reject(new Error("GraphQL rollup unavailable"));
      }
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            p0: {
              number: 5,
              mergeable: "MERGEABLE",
              baseRef: { compare: { aheadBy: 3, behindBy: state.behindBy } },
            },
          },
        },
      }));
    }
    const commitRead = /^repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/(.+)$/.exec(
      args[1] ?? "",
    );
    if (args[0] === "api" && commitRead) {
      const [, commit, what] = commitRead;
      const conclusion = state.conclusions[commit!];
      if (what!.startsWith("check-runs")) {
        return Promise.resolve(JSON.stringify(
          conclusion
            ? {
              total_count: 1,
              check_runs: [{
                id: 1,
                name: "integration",
                status: "completed",
                conclusion,
              }],
            }
            : { total_count: 0, check_runs: [] },
        ));
      }
      if (what === "status") {
        return Promise.resolve(
          JSON.stringify({ state: "pending", statuses: [] }),
        );
      }
      if (what!.startsWith("check-suites")) {
        return Promise.resolve(JSON.stringify({ check_suites: [] }));
      }
    }
    if (args[0] === "api" && args[1]?.includes("/compare/")) {
      return Promise.resolve(String(state.behindBy));
    }
    return Promise.reject(new Error(`Unexpected gh command: ${joined}`));
  };
  return { gh, mergeCalls };
}

Deno.test("freshness - rollup integration check on the combined head gates the real merge gate", async () => {
  const combined = sha("e");
  const options = {
    approvedDefaultBranch: {
      fleetAuthors: ["fleet-bot"],
      fetchReviewsFn: () =>
        Promise.resolve([
          {
            author: "human",
            state: "APPROVED",
            submittedAt: "2026-12-12T10:00:00Z",
            commitOid: combined,
          },
        ]),
    },
    isBaseMergeQueuedFn: () => Promise.resolve(false),
  };

  // The integration check on the combined commit is failing: not merged.
  const failing = createRollupGateRepo({
    headSha: combined,
    conclusions: { [combined]: "failure", [sha("f")]: "success" },
    behindBy: 0,
  });
  const blocked = await directMergePr(
    REPO,
    5,
    failing.gh,
    enforcePreMergeRequirements,
    options,
  );
  assertEquals(blocked, {
    ok: true,
    value: { merged: false, blocked: "checks_failed" },
  });
  assertEquals(failing.mergeCalls.length, 0);

  // Passing on the combined commit and level with the base: merges once,
  // pinned to that commit.
  const passing = createRollupGateRepo({
    headSha: combined,
    conclusions: { [combined]: "success" },
    behindBy: 0,
  });
  const merged = await directMergePr(
    REPO,
    5,
    passing.gh,
    enforcePreMergeRequirements,
    options,
  );
  assertEquals(merged, { ok: true, value: { merged: true } });
  assertEquals(passing.mergeCalls.length, 1);
  const argv = passing.mergeCalls[0] ?? [];
  assertEquals(argv[argv.indexOf("--match-head-commit") + 1], combined);
});
