/**
 * The production auto-merge sweep leaves a `needs-human` PR alone (Issue #6122).
 *
 * `sweepAutoMerge` skips on `pr.labels`, but the production listing never asked
 * for labels, so the skip could not fire. These drive the real `ensureAutoMerge`
 * with a recording `gh` that, like the real one, returns only the `--json`
 * fields requested. PR 7 carries `needs-human`; PR 8 is the allowed control.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import { createLogger } from "../lib/logger.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { resetAnnouncedDraftsForTest } from "../lib/auto_merge_sweep.ts";
import {
  BRANCH_REFRESH_REFUSAL_MARKER,
  type BranchRefreshRefusalState,
  readBranchRefreshRefusals,
  updateBranchRefreshRefusals,
} from "../lib/branch_refresh_refusal_streak.ts";
import { _resetGhSpawnRunner, _setGhSpawnRunner } from "../lib/gh_spawn.ts";
import {
  fakeGithubPrSearch,
  type FakeSearchPr,
} from "./support/github_graphql_fake.ts";
import type { TrustedAuthors } from "../lib/derived_authors.ts";

const REPO = "org/repo-a";
const WORKER_USER = "worker-bot";
const HELD = 7;
const CONTROL = 8;
const HEAD_SHA = "b".repeat(40);

const headOf = (n: number) => `issue-${100 + n}-fix`;

/** PR `n` as GitHub holds it. */
function ghPr(n: number): Record<string, unknown> {
  return {
    number: n,
    title: `PR ${n}`,
    baseRefName: "main",
    headRefName: headOf(n),
    isDraft: false,
    labels: n === HELD
      ? [{
        id: "LA_1",
        name: "needs-human",
        description: "A person owns this",
        color: "d93f0b",
      }]
      : [],
  };
}

/** Whether a `gh` argv names PR `n`, by number or head branch. */
function addresses(args: string[], n: number): boolean {
  const num = String(n);
  return args.some((arg) =>
    arg === num || arg.endsWith(`=${n}`) || arg.includes(headOf(n)) ||
    [...arg.matchAll(/\/(?:pulls?|issues)\/(\d+)|number:\s*(\d+)/g)].some(
      (match) => (match[1] ?? match[2]) === num,
    )
  );
}

/** A recording `gh` over the two open PRs, both unarmed and mergeable. */
function recordingGh(calls: string[][]): (args: string[]) => Promise<string> {
  return (args) => {
    calls.push(args);
    const flag = (name: string) => args[args.indexOf(name) + 1] ?? "";
    if (args[0] === "pr" && args[1] === "list") {
      const fields = flag("--json").split(",");
      const author = args.includes("--author") ? flag("--author") : WORKER_USER;
      const prs = author === WORKER_USER ? [ghPr(HELD), ghPr(CONTROL)] : [];
      return Promise.resolve(JSON.stringify(prs.map((pr) =>
        Object.fromEntries(
          Object.entries(pr).filter(([key]) => fields.includes(key)),
        )
      )));
    }
    const number = Number(
      args.find((a) => /^(number=)?[78]$/.test(a))?.slice(-1),
    );
    if (args[0] === "pr" && args[1] === "view") {
      return Promise.resolve(JSON.stringify({
        ...ghPr(number),
        state: "OPEN",
        headRefOid: HEAD_SHA,
        mergeable: "MERGEABLE",
        autoMergeRequest: null,
        mergeStateStatus: "CLEAN",
        reviewDecision: "",
        body: "",
      }));
    }
    if (args[0] === "api" && args[1] === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            defaultBranchRef: { name: "main" },
            pullRequest: {
              headRefName: headOf(number),
              baseRefName: "main",
              autoMergeRequest: null,
              timelineItems: { nodes: [] },
            },
          },
        },
      }));
    }
    if (args.includes(".default_branch")) return Promise.resolve("main");
    // A base with strict required checks, so the control PR is armed `--auto`.
    if (args[1]?.includes("/rules/branches/")) {
      const rule = {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: [{ context: "ci" }],
        },
      };
      return Promise.resolve(
        args.includes("--slurp") ? JSON.stringify([[rule]]) : rule.type,
      );
    }
    // No earlier diagnostic comment, so the sweep posts a new one.
    if (args[1]?.includes("/comments?")) return Promise.resolve("[]");
    if (args[1] === `repos/${REPO}/branches/main`) {
      return Promise.resolve(JSON.stringify({ protection: null }));
    }
    return Promise.resolve("");
  };
}

/** The label-less entry the prefetch and listing wrote before Issue #6122. */
function oldShapeEntry(n: number): Record<string, unknown> {
  const { labels: _labels, ...entry } = ghPr(n);
  return { ...entry, author: WORKER_USER };
}

interface Scenario {
  /** Run the real prefetch over these PRs before the sweep. */
  prefetch?: FakeSearchPr[];
  /** Seed an old-shape `prs_` cache entry before the sweep. */
  seedOldShape?: boolean;
  /** Run the post-scan pass. */
  refreshOpenPrs?: boolean;
  /** Seed an already notified branch-refresh refusal for PR 7. */
  seedRefusal?: boolean;
  /** Receives the persisted refusal state after the sweep. */
  onRefusals?: (state: BranchRefreshRefusalState) => void;
}

/** Run the production `ensureAutoMerge` and return the sweep's `gh` calls. */
async function sweep(scenario: Scenario = {}): Promise<string[][]> {
  resetAnnouncedDraftsForTest();
  const calls: string[][] = [];
  const gh = recordingGh(calls);
  const workDir = await Deno.makeTempDir({
    prefix: "auto-merge-needs-human-6122-",
  });
  // The sweep continues into merge helpers whose defaults also spawn gh.
  _setGhSpawnRunner(async (args) => ({
    code: 0,
    success: true,
    stdout: await gh([...args]),
    stderr: "",
  }));
  try {
    const trusted: TrustedAuthors = {
      allowedAuthors: [WORKER_USER],
      authorisedCommenters: [WORKER_USER],
    };
    const { deps } = await createProductionRunCoreDeps({
      repoDir: workDir,
      workDir,
      githubUser: WORKER_USER,
      logger: createLogger({ write: () => {} }),
      config: {
        ...buildDefaultWorkerConfig(),
        workDir,
        repos: [REPO],
        allowedAuthors: [WORKER_USER],
        fleetPrAuthors: [],
      },
      autoMergeGhCommandFn: gh,
      fleetPrefetchGhCommandFn: fakeGithubPrSearch(scenario.prefetch ?? []).gh,
      resolveTrustedAuthors: () =>
        Promise.resolve({
          ok: true as const,
          byRepo: new Map<string, TrustedAuthors>([[REPO, trusted]]),
        }),
    });
    if (scenario.prefetch) {
      assertEquals((await deps.refreshTrustedAuthors!()).ok, true);
      await deps.prefetchFleetOpenPrs!();
    }
    if (scenario.seedOldShape) {
      await new IssueCache(`${workDir}/.gh-scan-cache`).write(
        REPO,
        `prs_${WORKER_USER}`,
        [oldShapeEntry(HELD), oldShapeEntry(CONTROL)],
      );
    }
    if (scenario.seedRefusal) {
      await updateBranchRefreshRefusals(workDir, (state) => {
        state.set(`${REPO}#${HELD}`, {
          reason: "test-merge-parents-stale",
          streak: 2,
          lastSeenAtMs: Date.now(),
          notified: true,
        });
        return Promise.resolve();
      });
    }
    const result = await deps.ensureAutoMerge!(
      scenario.refreshOpenPrs ? { refreshOpenPrs: true } : undefined,
    );
    assert(result.ok, "the sweep itself must succeed");
    scenario.onRefusals?.(await readBranchRefreshRefusals(workDir));
  } finally {
    _resetGhSpawnRunner();
    await Deno.remove(workDir, { recursive: true }).catch(() => undefined);
  }
  return calls;
}

/** PR 7 receives no `gh` call; PR 8 is still armed or merged. */
function assertHeldAndControlMerged(calls: string[][]): void {
  assertEquals(
    calls.filter((c) => addresses(c, HELD)),
    [],
    "no gh call may address the needs-human PR",
  );
  assert(
    calls.some((c) =>
      c[0] === "pr" && c[1] === "merge" && addresses(c, CONTROL)
    ),
    `the unlabelled control PR must be merged: ${JSON.stringify(calls)}`,
  );
}

/** The per-author `gh pr list` calls the sweep issued. */
function authorListings(calls: string[][]): string[][] {
  return calls.filter((c) =>
    c[0] === "pr" && c[1] === "list" && c.includes("--author")
  );
}

const fleetPrs = (held: Partial<FakeSearchPr>): FakeSearchPr[] =>
  [HELD, CONTROL].map((n) => ({
    repo: REPO,
    number: n,
    author: WORKER_USER,
    headRefName: headOf(n),
    ...(n === HELD ? held : {}),
  }));

Deno.test("Issue #6122: a needs-human PR listed live is left alone", async () => {
  assertHeldAndControlMerged(await sweep());
});

Deno.test("Issue #6122: a needs-human PR served from the prefetch is left alone", async () => {
  const calls = await sweep({
    prefetch: fleetPrs({ labels: ["needs-human"] }),
  });

  assertEquals(authorListings(calls), [], "served from the prefetched cache");
  assertHeldAndControlMerged(calls);
});

Deno.test("Issue #6122: a label-less cache entry is re-listed, and the needs-human PR left alone", async () => {
  const calls = await sweep({ seedOldShape: true });

  assertEquals(authorListings(calls).length > 0, true, "re-listed live");
  assertHeldAndControlMerged(calls);
});

Deno.test("Issue #6122: the post-scan live pass leaves a needs-human PR alone", async () => {
  assertHeldAndControlMerged(
    await sweep({ seedOldShape: true, refreshOpenPrs: true }),
  );
});

Deno.test("Issue #6122: a prefetched PR whose labels overflowed a page is re-listed live", async () => {
  // The search's page holds no needs-human; the live listing does.
  const calls = await sweep({
    prefetch: fleetPrs({ labels: ["bug"], extraLabels: 1 }),
  });

  assertHeldAndControlMerged(calls);
});

Deno.test("Issue #6122: a needs-human PR's refusal comment says on hold, not recovered", async () => {
  let refusals: BranchRefreshRefusalState | undefined;
  const calls = await sweep({
    seedRefusal: true,
    onRefusals: (state) => refusals = state,
  });

  const toHeld = calls.filter((c) => addresses(c, HELD));
  const writes = toHeld.filter((c) => c[0] === "pr" && c[1] === "comment");
  assertEquals(writes.length, 1, JSON.stringify(toHeld));
  const body = writes[0]![writes[0]!.indexOf("--body") + 1]!;
  assert(body.includes("Branch refresh is on hold"), body);
  assert(!body.includes("automatic recovery continues"), body);
  // Besides the comment, only the marker-comment lookup names PR 7.
  assertEquals(
    toHeld.filter((c) =>
      c !== writes[0] &&
      !(c[0] === "api" && c[1]?.includes(`/issues/${HELD}/comments?`))
    ),
    [],
    "PR 7 must not be viewed, merged or otherwise written",
  );
  assert(
    calls.some((c) =>
      c[0] === "pr" && c[1] === "merge" && addresses(c, CONTROL)
    ),
    "the unlabelled control PR must be merged",
  );
  assert(body.startsWith(BRANCH_REFRESH_REFUSAL_MARKER), body);
  assertEquals(refusals?.has(`${REPO}#${HELD}`), false);
});
