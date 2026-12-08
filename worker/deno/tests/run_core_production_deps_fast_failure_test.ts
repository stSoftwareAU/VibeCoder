/**
 * Production wiring for the durable fast-failure back-off (Issue #1950).
 *
 * The tracker's own behaviour is covered in
 * `repo_fast_failure_tracker_test.ts`; these cases assert that the worker's
 * production deps are wired to the same sidecar — that a counter written by
 * one process is read by the next (the restart requirement), that the cycle
 * summary names it, and that a success clears it.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import type { ProductionDepsOptions } from "../lib/run_core_production_deps.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  backedOffRepos,
  loadRepoFastFailureStates,
  recordRepoFastFailure,
  resolveRepoFastFailurePolicy,
} from "../lib/repo_fast_failure_tracker.ts";
import { createLogger } from "../lib/logger.ts";
import { _resetGhSpawnRunner, _setGhSpawnRunner } from "../lib/gh_spawn.ts";
import type { RunOutcome } from "../lib/run_outcome.ts";
import {
  formatFastFailureCommentMarker,
  formatRepoFastFailureMarker,
  formatRepoFastFailureTallyBody,
  parseFastFailureCommentMarker,
} from "../lib/repo_fast_failure_issue.ts";
import { createRepoFastFailureGhStub } from "./support/repo_fast_failure_github.ts";
import { envFrom } from "./support/env_lookup.ts";

const REPO = "org/broken";

const silentLogger = createLogger({ write: () => {} });

function options(workDir: string): ProductionDepsOptions {
  return {
    repoDir: `${workDir}/repo`,
    workDir,
    githubUser: "test-user",
    logger: silentLogger,
    config: buildDefaultWorkerConfig(),
  };
}

/**
 * Seed the sidecar exactly as a previous worker process would have — the
 * back-off must be visible to a freshly built set of deps.
 */
async function seedBackedOffRepo(workDir: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  for (const offset of [300, 200, 100]) {
    const result = await recordRepoFastFailure({
      workDir,
      nowSeconds: () => now - offset,
      repo: REPO,
      failure: {
        phase: "setup",
        message: "quality.sh: line 3: deno: command not found",
        issueNumber: 11,
        elapsedSeconds: 9,
      },
    });
    assert(result.ok, result.ok ? "" : result.error.message);
  }
}

Deno.test("fast-failure deps - the cycle summary names a repository a previous process backed off", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "deps-fast-failure-" });
  try {
    await seedBackedOffRepo(workDir);

    const { deps, cleanup } = await createProductionRunCoreDeps(
      options(workDir),
    );
    try {
      assert(deps.describeRepoFastFailures);
      const line = await deps.describeRepoFastFailures();
      assert(line !== null);
      assertStringIncludes(line, `${REPO}: 3 fast failures`);
      assertStringIncludes(line, "backed off until");
    } finally {
      cleanup();
    }
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("fast-failure deps - the top-of-cycle reset does not clear the durable back-off", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "deps-fast-failure-" });
  try {
    await seedBackedOffRepo(workDir);

    const { deps, cleanup } = await createProductionRunCoreDeps(
      options(workDir),
    );
    try {
      // `run_core.ts` calls this at the top of every scan. Before Issue
      // #1950 it was the only per-repo state there was, so a repository
      // failing at setup was fully claimable again one cycle later.
      await deps.resetRepoFailures();
    } finally {
      cleanup();
    }

    assertEquals([...await backedOffRepos({ workDir })], [REPO]);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("fast-failure deps - recordRepoSuccess releases the back-off", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "deps-fast-failure-" });
  try {
    await seedBackedOffRepo(workDir);
    assertEquals([...await backedOffRepos({ workDir })], [REPO]);

    const { deps, cleanup } = await createProductionRunCoreDeps(
      options(workDir),
    );
    try {
      await deps.recordRepoSuccess(REPO);
    } finally {
      cleanup();
    }

    assertEquals((await backedOffRepos({ workDir })).size, 0);
    assert(deps.describeRepoFastFailures);
    assertEquals(await deps.describeRepoFastFailures(), null);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

/**
 * Release one `no_pr` outcome through the real production deps, with every
 * `gh` call answered by a stateful issue service. Returns the durable local
 * count and the tally issues/comments stored by GitHub.
 */
async function releaseNoPr(
  outcome: Extract<RunOutcome, { kind: "no_pr" }>,
): Promise<{ count: number; tallyBodies: string[]; tallyComments: string[] }> {
  const workDir = await Deno.makeTempDir({ prefix: "deps-fast-failure-" });
  const github = createRepoFastFailureGhStub(9001, REPO, "test-user");
  _setGhSpawnRunner(async (args) => ({
    code: 0,
    success: true,
    stdout: args[0] === "issue" && args[2] === "21"
      ? "[]"
      : await github.ghFn([...args]),
    stderr: "",
  }));
  try {
    const { deps, cleanup } = await createProductionRunCoreDeps(
      options(workDir),
    );
    try {
      assert(deps.releaseClaim);
      await deps.releaseClaim(REPO, 21, outcome);
    } finally {
      cleanup();
    }
    const states = await loadRepoFastFailureStates({ workDir });
    return {
      count: states.find((s) => s.repo === REPO)?.count ?? 0,
      tallyBodies: [...github.issues.values()].map((issue) => issue.body),
      tallyComments: [...github.issues.values()].flatMap((issue) =>
        issue.comments.map((comment) => comment.body)
      ),
    };
  } finally {
    _resetGhSpawnRunner();
    await Deno.remove(workDir, { recursive: true });
  }
}

function noPrOutcome(
  phase: string,
  category: "unknown" | "zero_output",
): Extract<RunOutcome, { kind: "no_pr" }> {
  return {
    kind: "no_pr",
    category,
    phase,
    elapsedSeconds: 12,
    message: "repository administration refused",
  };
}

for (const category of ["unknown", "zero_output"] as const) {
  Deno.test(`fast-failure deps - a released admin_only_repair ${category} outcome is never counted or tallied (Issue #5727)`, async () => {
    const result = await releaseNoPr(
      noPrOutcome("admin_only_repair", category),
    );
    assertEquals(result.count, 0);
    assertEquals(result.tallyBodies, []);
    assertEquals(result.tallyComments, []);
  });

  Deno.test(`fast-failure deps - control: the same ${category} outcome in the setup phase is counted and tallied`, async () => {
    const result = await releaseNoPr(noPrOutcome("setup", category));
    assertEquals(result.count, 1);
    assertEquals(result.tallyBodies, [
      formatRepoFastFailureTallyBody(REPO, resolveRepoFastFailurePolicy()),
    ]);
    assertEquals(
      result.tallyComments.map((body) =>
        parseFastFailureCommentMarker(body)?.phase
      ),
      ["setup"],
    );
  });
}

Deno.test("fast-failure deps - findNextIssue releases an action-only legacy backoff but retains repository failures", async () => {
  for (const setupFailures of [0, 1]) {
    const workDir = await Deno.makeTempDir();
    const lines: string[] = [];
    const otherRepo = "org/independent";
    const now = new Date().toISOString();
    const policy = resolveRepoFastFailurePolicy({ threshold: 1 });
    // Stateful: the release edits this body, as GitHub would.
    const diagnostic = {
      body: `${
        formatRepoFastFailureMarker(REPO)
      }\n\n**Backed off** at ${now}: 3 fast failures across the fleet in the last 24 h (threshold 1). Every host now skips ${REPO} until this issue is closed.\n\n${
        formatRepoFastFailureTallyBody(REPO, policy)
      }`,
    };
    const comments = [
      "admin_only_repair",
      "admin_only_repair",
      "admin_only_repair",
      ...Array<string>(setupFailures).fill("setup"),
    ].map((phase) => ({
      body: `${
        formatFastFailureCommentMarker({
          host: "old-host",
          at: now,
          issue: `${REPO}#7`,
        })
      }\n${phase} after 12s: gh: Not Found (HTTP 404)`,
      user: { login: "test-user" },
    }));
    const gh = async (args: readonly string[]): Promise<string> => {
      if (args[0] === "search") {
        return JSON.stringify([{
          number: 99,
          body: diagnostic.body,
          state: "open",
          author: { login: "test-user" },
          repository: { nameWithOwner: REPO },
        }]);
      }
      if (args[0] === "api" && args[1]?.includes("/issues/99/comments?")) {
        return JSON.stringify(comments);
      }
      if (args[0] === "issue" && args[1] === "list") {
        const repo = args[args.indexOf("--repo") + 1];
        return JSON.stringify([{
          number: repo === REPO ? 101 : 202,
          title: "Fix parser",
          body: "Correct the parser error",
          author: { login: "alice" },
          labels: [{ name: "work-on" }],
          assignees: [],
          milestone: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          url: `https://github.com/${repo}/issues/101`,
        }]);
      }
      if (args[0] === "api" && args[1]?.includes("/timeline")) {
        return JSON.stringify([{
          event: "labeled",
          label: { name: "work-on" },
          actor: { login: "alice" },
          created_at: "2026-01-02T00:00:00Z",
        }]);
      }
      if (
        args[0] === "api" &&
        (args[1]?.includes("/sub_issues?") ||
          args[1]?.includes("/milestones?") || args[1]?.includes("/comments?"))
      ) return "[]";
      if (
        args[0] === "api" && args[1] === "graphql" &&
        args.some((a) => a.includes("timelineItems"))
      ) {
        return JSON.stringify({
          data: {
            repository: {
              n0: {
                timelineItems: {
                  nodes: [{
                    __typename: "LabeledEvent",
                    label: { name: "work-on" },
                    actor: { login: "alice" },
                    createdAt: "2026-01-02T00:00:00Z",
                  }],
                },
              },
            },
          },
        });
      }
      if (args[0] === "pr" && args[1] === "list") return "[]";
      if (args[0] === "issue" && args[1] === "view") {
        return JSON.stringify({ body: diagnostic.body });
      }
      if (args[0] === "issue" && args[1] === "edit") {
        diagnostic.body = args[args.indexOf("--body") + 1]!;
        return "";
      }
      if (args[0] === "issue" && args[1] === "comment") return "";
      throw new Error(`unexpected scan request: ${args.join(" ")}`);
    };
    _setGhSpawnRunner(async (args) => ({
      code: 0,
      success: true,
      stdout: await gh(args),
      stderr: "",
    }));
    try {
      // Fresh factories and their caches model successive worker processes.
      for (let restart = 0; restart < 2; restart++) {
        const { deps, cleanup } = await createProductionRunCoreDeps({
          ...options(workDir),
          repoDir: workDir,
          logger: createLogger({ write: (line) => lines.push(line) }),
          env: envFrom({ HOME: workDir, TMPDIR: workDir }),
          config: {
            ...buildDefaultWorkerConfig(),
            workDir,
            repos: [REPO, otherRepo],
            allowedAuthors: ["alice"],
            fleetPrAuthors: ["test-user"],
            shuffleRepos: false,
            repoFastFailureThreshold: 1,
          },
          idleDetectGhCommandFn: gh,
          fleetPrefetchGhCommandFn: gh,
          graphqlQuotaProbe: () =>
            Promise.resolve({
              ok: false,
              error: new Error("offline quota fixture"),
            }),
          cargoClaimDeferredReposFn: () => Promise.resolve(new Map()),
          resolveTrustedAuthors: () =>
            Promise.resolve({
              ok: true,
              byRepo: new Map(
                [REPO, otherRepo].map((
                  repo,
                ) => [repo, {
                  allowedAuthors: ["alice"],
                  authorisedCommenters: ["alice"],
                }]),
              ),
            }),
          weekPaceGate: {
            isEngaged: () => Promise.resolve(false),
            lastEngaged: () => false,
          },
        });
        try {
          assertEquals((await deps.refreshTrustedAuthors!()).ok, true);
          assertEquals(
            await deps.describeRepoFastFailures!(),
            // The first scan writes the release and names it; the next
            // process finds no back-off left in the body to name.
            setupFailures === 0
              ? restart === 0
                ? `repo-fast-failures: ${REPO}: fleet back-off released — 3 admin-only repair refusals scoped to their action, 0 repository or unknown failures (threshold 1) (${REPO}#99)`
                : null
              : `repo-fast-failures: ${REPO}: backed off fleet-wide (${REPO}#99)`,
          );
          const result = await deps.findNextIssue({
            ...(setupFailures === 0
              ? { excludeRepos: new Set([otherRepo]) }
              : {}),
            onScanSummary: (summary) => lines.push(JSON.stringify(summary)),
          });
          assert(result.ok, result.ok ? "" : result.error.message);
          assertEquals(
            result.value?.repo,
            setupFailures === 0 ? REPO : otherRepo,
            lines.join("\n"),
          );
          assertEquals(
            result.value?.issueNumber,
            setupFailures === 0 ? 101 : 202,
          );
        } finally {
          cleanup();
        }
      }
    } finally {
      _resetGhSpawnRunner();
      await Deno.remove(workDir, { recursive: true });
    }
  }
});
