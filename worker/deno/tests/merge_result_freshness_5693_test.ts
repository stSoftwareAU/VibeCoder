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
  /** The head GitHub holds now; defaults to `sha` (a repair push moves it). */
  current?: string;
}

interface FakeFile {
  filename: string;
  status?: string;
  sha: string;
  previous_filename?: string | null;
}

interface FakeRepo {
  prs: FakePr[];
  /** How many times the base tip has moved. */
  baseAdvances: number;
  compareCalls: string[];
  /** Base history, oldest first: the tip is the last entry. */
  baseLog: { id: string; parents: string[]; landedPr?: number }[];
  calls: string[][];
  /** Overrides the compare answer (to model unreadable evidence). */
  compareOverride?: () => Promise<string>;
  /** PR change (files against the base tip) per commit, for carry-over. */
  commitFiles: Record<string, FakeFile[]>;
  /** Base commit each PR commit branched from or last merged. */
  commitMergeBase: Record<string, string>;
  /** Base history, oldest first: files each base commit touched. */
  baseHistory: { id: string; files: (string | FakeFile)[] }[];
  /** Makes carry-over compare reads throw. */
  carryOverError?: string;
  /** Makes the merge call throw. */
  mergeError?: string;
  gh: (args: string[]) => Promise<string>;
}

function createRepo(prs: FakePr[]): FakeRepo {
  const repo: FakeRepo = {
    prs,
    baseAdvances: 0,
    compareCalls: [],
    commitFiles: {},
    commitMergeBase: {},
    baseHistory: [],
    baseLog: [{ id: "base0", parents: [] }],
    calls: [],
    gh: (args) => {
      repo.calls.push(args);
      const joined = args.join(" ");
      // Issue #5693: every direct merge reads the reviews; none here.
      if (joined.includes("--json reviews")) return Promise.resolve("[]");
      if (args[0] === "pr" && args[1] === "view") {
        const pr = repo.prs.find((p) => String(p.number) === args[2]);
        return Promise.resolve(pr?.base ?? "");
      }
      if (joined.includes("default_branch")) return Promise.resolve("main");
      if (
        args[0] === "api" && args[1]?.includes("/compare/") &&
        args[3]?.includes("merge_base_commit")
      ) {
        if (repo.carryOverError) {
          return Promise.reject(new Error(repo.carryOverError));
        }
        const [left, right] = args[1].split("/compare/")[1]!.split("...");
        const baseIds = repo.baseHistory.map((c) => c.id);
        if (baseIds.includes(left!)) {
          // Base commits taken in between: (left, right].
          const from = baseIds.indexOf(left!);
          const to = baseIds.indexOf(right!);
          const files = repo.baseHistory.slice(from + 1, to + 1)
            .flatMap((c) => c.files).map((f) =>
              typeof f === "string"
                ? {
                  filename: f,
                  status: "modified",
                  sha: "x",
                  previous_filename: null,
                }
                : {
                  filename: f.filename,
                  status: f.status ?? "modified",
                  sha: f.sha,
                  previous_filename: f.previous_filename ?? null,
                }
            );
          return Promise.resolve(
            JSON.stringify({ mb: left, files, n: files.length }),
          );
        }
        const files = repo.commitFiles[right!];
        const mb = repo.commitMergeBase[right!];
        if (!files || !mb) return Promise.reject(new Error("HTTP 404"));
        const shaped = files.map((f) => ({
          filename: f.filename,
          status: f.status ?? "modified",
          sha: f.sha,
          previous_filename: f.previous_filename ?? null,
        }));
        return Promise.resolve(
          JSON.stringify({ mb, files: shaped, n: shaped.length }),
        );
      }
      if (args[0] === "api" && args[1]?.includes("/compare/")) {
        repo.compareCalls.push(args[1]);
        if (repo.compareOverride) return repo.compareOverride();
        const sha = args[1].split("...")[1];
        const pr = repo.prs.find((p) => p.sha === sha);
        if (!pr) return Promise.reject(new Error("HTTP 404: unknown sha"));
        return Promise.resolve(String(repo.baseAdvances - pr.gatedAtAdvance));
      }
      if (args[0] === "pr" && args[1] === "merge") {
        if (repo.mergeError) return Promise.reject(new Error(repo.mergeError));
        // GitHub refuses a pinned merge when the head is no longer the pin.
        const pr = repo.prs.find((p) => String(p.number) === args[2]);
        const pin = args[args.indexOf("--match-head-commit") + 1];
        if (pr && pin !== (pr.current ?? pr.sha)) {
          return Promise.reject(new Error(HEAD_MOVED));
        }
        // A merged PR becomes the new base tip: a merge commit has two
        // parents (the old tip and the PR head), a squash commit only one.
        const method = ["--squash", "--merge"].filter((m) => args.includes(m));
        if (method.length !== 1) {
          return Promise.reject(new Error("a single merge method is required"));
        }
        const tip = repo.baseLog[repo.baseLog.length - 1]!;
        repo.baseLog.push({
          id: `base${repo.baseLog.length}`,
          parents: method[0] === "--merge" ? [tip.id, pin!] : [tip.id],
          landedPr: pr?.number,
        });
        repo.baseAdvances++;
        return Promise.resolve("Merged");
      }
      return Promise.reject(new Error(`Unexpected gh command: ${joined}`));
    },
  };
  return repo;
}

/** Asserts the base is untouched: no PR landed, so the tip is the original. */
function assertNothingLanded(repo: { baseLog: { id: string }[] }, label = "") {
  assertEquals(repo.baseLog.map((c) => c.id), ["base0"], label);
}

/** Asserts exactly these PRs landed on the base, in order. */
function assertLanded(repo: FakeRepo, expected: number[]) {
  assertEquals(repo.baseLog.slice(1).map((c) => c.landedPr), expected);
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
  assertNothingLanded(repo);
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
  assertLanded(repo, [1]);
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
    assertNothingLanded(repo, label);
  }

  const control = createRepo([plainPr(1, "a")]);
  control.compareOverride = () => Promise.resolve("0");
  const ok = await directMergePr(REPO, 1, control.gh, gateFor(control));
  assertEquals(ok, { ok: true, value: { merged: true } });
  assertLanded(control, [1]);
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
  assertNothingLanded(repo);
});

Deno.test("freshness - stale check after repair: a head that moved after the gate read defers head_moved with no merge", async () => {
  const repo = createRepo([plainPr(1, "a")]);
  // A repair push lands after the gate read the old head.
  const baseGate = gateFor(repo);
  const gate: PreMergeGateFn = async (...a) => {
    const out = await baseGate(...a);
    repo.prs[0]!.current = sha("9");
    return out;
  };

  const result = await directMergePr(REPO, 1, repo.gh, gate);

  assertEquals(result, {
    ok: true,
    value: { merged: false, blocked: "head_moved" },
  });
  assertNothingLanded(repo);
});

Deno.test("freshness - unchanged result merges with the policy's method", async () => {
  const syncPr: FakePr = {
    number: 2,
    base: MILESTONE_BASE,
    head: `sync/milestone-${SLUG}`,
    sha: sha("b"),
    gatedAtAdvance: 0,
  };
  const squashed = plainPr(1, "a");
  for (const pr of [squashed, syncPr]) {
    const repo = createRepo([pr]);
    const result = await directMergePr(
      REPO,
      pr.number,
      repo.gh,
      gateFor(repo),
    );

    assertEquals(result, { ok: true, value: { merged: true } }, pr.head);
    assertLanded(repo, [pr.number]);
    // A squash lands one new parent-linked commit that never records the PR
    // head; a merge commit records both the previous tip and the PR head.
    const tip = repo.baseLog[repo.baseLog.length - 1]!;
    assertEquals(
      tip.parents,
      pr === squashed ? ["base0"] : ["base0", pr.sha],
      pr.head,
    );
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
  assertNothingLanded(advanced);

  const level = createRepo([rollup()]);
  const merged = await directMergePr(
    REPO,
    3,
    level.gh,
    gateFor(level),
    options,
  );
  assertEquals(merged, { ok: true, value: { merged: true } });
  assertLanded(level, [3]);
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
  // The repair push changed one of the PR's files.
  repo.baseHistory = [{ id: "b0", files: [] }];
  repo.commitMergeBase[oldSha] = "b0";
  repo.commitMergeBase[newSha] = "b0";
  repo.commitFiles[oldSha] = [{ filename: "src/a.ts", sha: "blob1" }];
  repo.commitFiles[newSha] = [{ filename: "src/a.ts", sha: "blob2" }];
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
  assertNothingLanded(repo);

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
  assertLanded(repo, [4]);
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
  const landed: string[] = [];
  const head = `milestone/${SLUG}`;
  const gh = (args: string[]): Promise<string> => {
    const joined = args.join(" ");
    if (args[0] === "pr" && args[1] === "merge") {
      // GitHub refuses a merge pinned to anything but the current head.
      if (args[args.indexOf("--match-head-commit") + 1] !== state.headSha) {
        return Promise.reject(new Error(HEAD_MOVED));
      }
      landed.push(state.headSha);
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
  return { gh, landed };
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
  assertEquals(failing.landed, []);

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
  assertEquals(passing.landed, [combined]);
});

// ---------------------------------------------------------------------------
// Approval carry-over across a base-sync push (Issue #5693)
// ---------------------------------------------------------------------------

const X = sha("1");
const H = sha("2");

/** A default-branch PR approved at X and now at head H, with a model. */
function carryOverRepo(model: {
  xFiles: FakeFile[];
  hFiles: FakeFile[];
  xBase?: string;
  hBase?: string;
  baseTouched?: (string | FakeFile)[];
}) {
  const repo = createRepo([{
    number: 6,
    base: "main",
    head: "issue-6-thing",
    sha: H,
    gatedAtAdvance: 0,
  }]);
  repo.baseHistory = [
    { id: "b0", files: [] },
    { id: "b1", files: model.baseTouched ?? ["docs/other.md"] },
  ];
  repo.commitMergeBase[X] = model.xBase ?? "b0";
  repo.commitMergeBase[H] = model.hBase ?? "b1";
  repo.commitFiles[X] = model.xFiles;
  repo.commitFiles[H] = model.hFiles;
  return repo;
}

const approvedAt = (oid: string): PrReview[] => [{
  author: "human",
  state: "APPROVED",
  submittedAt: "2026-12-12T10:00:00Z",
  commitOid: oid,
}];

const carryOptions = (reviews: PrReview[]) => ({
  approvedDefaultBranch: {
    fleetAuthors: ["fleet-bot"],
    fetchReviewsFn: () => Promise.resolve(reviews),
  },
  isBaseMergeQueuedFn: () => Promise.resolve(false),
});

const PR_FILES: FakeFile[] = [
  { filename: "src/a.ts", sha: "blobA" },
  { filename: "src/b.ts", sha: "blobB", status: "added" },
];

Deno.test("carry-over - a clean base sync keeps the approval (no new human review)", async () => {
  const repo = carryOverRepo({ xFiles: PR_FILES, hFiles: PR_FILES });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result, { ok: true, value: { merged: true } });
  assertLanded(repo, [6]);
});

Deno.test("carry-over - a repair push that changed a PR file needs a fresh approval", async () => {
  const repo = carryOverRepo({
    xFiles: PR_FILES,
    hFiles: [PR_FILES[0]!, { filename: "src/b.ts", sha: "blobB2" }],
  });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result, {
    ok: true,
    value: { merged: false, blocked: "default_branch_unapproved" },
  });
  assertNothingLanded(repo);
});

Deno.test("carry-over - same blobs but the base movement touched a PR file needs a fresh approval", async () => {
  const repo = carryOverRepo({
    xFiles: PR_FILES,
    hFiles: PR_FILES,
    baseTouched: ["src/a.ts"],
  });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result, {
    ok: true,
    value: { merged: false, blocked: "default_branch_unapproved" },
  });
  assertNothingLanded(repo);
});

Deno.test("carry-over - an unreadable compare refuses the merge, naming the cause", async () => {
  const repo = carryOverRepo({ xFiles: PR_FILES, hFiles: PR_FILES });
  repo.carryOverError = "HTTP 502: Bad Gateway";
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "HTTP 502: Bad Gateway");
    assertStringIncludes(result.error.message, "5693");
  }
  assertNothingLanded(repo);
});

Deno.test("carry-over - a file list at GitHub's 300-file cap cannot be proven and is not covered", async () => {
  const many: FakeFile[] = Array.from(
    { length: 300 },
    (_, i) => ({ filename: `f${i}.ts`, sha: `s${i}` }),
  );
  const repo = carryOverRepo({ xFiles: many, hFiles: many });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result, {
    ok: true,
    value: { merged: false, blocked: "default_branch_unapproved" },
  });
  assertNothingLanded(repo);
});

Deno.test("carry-over - an approval at the head itself needs no compare reads", async () => {
  const repo = carryOverRepo({ xFiles: PR_FILES, hFiles: PR_FILES });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(H)),
  );
  assertEquals(result, { ok: true, value: { merged: true } });
});

/** Wrap the fake so the carry-over compare answer is altered before use. */
function malformed(
  repo: FakeRepo,
  alter: (answer: Record<string, unknown>, path: string) => void,
) {
  const inner = repo.gh;
  repo.gh = async (args) => {
    const out = await inner(args);
    if (args[0] === "api" && args[3]?.includes("merge_base_commit")) {
      const answer = JSON.parse(out) as Record<string, unknown>;
      alter(answer, args[1] ?? "");
      return JSON.stringify(answer);
    }
    return out;
  };
}

Deno.test("carry-over - a compare answer with no merge base refuses the merge, naming the field", async () => {
  const repo = carryOverRepo({ xFiles: PR_FILES, hFiles: PR_FILES });
  malformed(repo, (a) => {
    delete a.mb;
  });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "merge_base_commit.sha");
  }
  assertNothingLanded(repo);
});

Deno.test("carry-over - a compare file with no sha refuses the merge, naming the field", async () => {
  const repo = carryOverRepo({ xFiles: PR_FILES, hFiles: PR_FILES });
  malformed(repo, (a) => {
    const files = a.files as Record<string, unknown>[];
    if (files.length > 0) delete files[0]!.sha;
  });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result.ok, false);
  if (!result.ok) assertStringIncludes(result.error.message, "sha");
  assertNothingLanded(repo);
});

Deno.test("carry-over - an approved commit and head on the same merge base carry over and merge", async () => {
  // A no-op re-push: the same change, re-committed with identical blobs.
  const repo = carryOverRepo({
    xFiles: PR_FILES,
    hFiles: PR_FILES,
    xBase: "b1",
    hBase: "b1",
  });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result, { ok: true, value: { merged: true } });
  assertLanded(repo, [6]);
});

Deno.test("carry-over - a rewritten base history (movement merge base differs) is not covered", async () => {
  const repo = carryOverRepo({ xFiles: PR_FILES, hFiles: PR_FILES });
  malformed(repo, (answer, path) => {
    if (path.endsWith("/compare/b0...b1")) answer.mb = "rewritten";
  });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result, {
    ok: true,
    value: { merged: false, blocked: "default_branch_unapproved" },
  });
  assertNothingLanded(repo);
});

const RENAMED_PR_FILES: FakeFile[] = [
  {
    filename: "src/b.ts",
    status: "renamed",
    sha: "blobB",
    previous_filename: "src/a.ts",
  },
];

const HELD = {
  ok: true,
  value: { merged: false, blocked: "default_branch_unapproved" },
} as const;

Deno.test("carry-over - a base movement touching the PR's renamed-from path is not covered", async () => {
  const repo = carryOverRepo({
    xFiles: RENAMED_PR_FILES,
    hFiles: RENAMED_PR_FILES,
    baseTouched: ["src/a.ts"],
  });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result, HELD);
  assertNothingLanded(repo);
});

Deno.test("carry-over - a base rename away from one of the PR's files is not covered", async () => {
  const repo = carryOverRepo({
    xFiles: PR_FILES,
    hFiles: PR_FILES,
    baseTouched: [{
      filename: "src/moved.ts",
      status: "renamed",
      sha: "blobM",
      previous_filename: "src/a.ts",
    }],
  });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result, HELD);
  assertNothingLanded(repo);
});

Deno.test("carry-over - a PR rename with base movement elsewhere carries over and merges", async () => {
  const repo = carryOverRepo({
    xFiles: RENAMED_PR_FILES,
    hFiles: RENAMED_PR_FILES,
    baseTouched: ["docs/other.md"],
  });
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(approvedAt(X)),
  );
  assertEquals(result, { ok: true, value: { merged: true } });
  assertLanded(repo, [6]);
});

/** Four reviewers each approved a different earlier commit; one carries over. */
function capRepo(carrying: number) {
  const repo = carryOverRepo({ xFiles: PR_FILES, hFiles: PR_FILES });
  const commits = [1, 2, 3, 4].map((i) => sha(String(i + 2)));
  commits.forEach((oid, i) => {
    repo.commitMergeBase[oid] = "b0";
    repo.commitFiles[oid] = i + 1 === carrying
      ? PR_FILES
      : [{ filename: `other${i}.ts`, sha: `o${i}` }];
  });
  const reviews: PrReview[] = commits.map((oid, i) => ({
    author: `human${i}`,
    state: "APPROVED",
    submittedAt: "2026-12-12T10:00:00Z",
    commitOid: oid,
  }));
  return { repo, reviews };
}

Deno.test("carry-over - only the first three stale approvals are examined: a carrying fourth is held", async () => {
  const { repo, reviews } = capRepo(4);
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(reviews),
  );
  assertEquals(result, HELD);
  assertNothingLanded(repo);
});

Deno.test("carry-over - a carrying third stale approval is within the cap and merges", async () => {
  const { repo, reviews } = capRepo(3);
  const result = await directMergePr(
    REPO,
    6,
    repo.gh,
    gateFor(repo),
    carryOptions(reviews),
  );
  assertEquals(result, { ok: true, value: { merged: true } });
  assertLanded(repo, [6]);
});
