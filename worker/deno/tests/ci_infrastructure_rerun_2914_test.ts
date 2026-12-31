/**
 * Tests for infrastructure-vs-code triage of red CI checks (Issue #2914).
 *
 * A PR whose only red checks are `cancelled` used to be invisible to the
 * CI-fix scan — nothing re-ran them, and the PR sat stuck forever. These
 * tests drive the real `findFailedCiChecks` against an injected `gh`
 * stub — no network — to confirm cancelled and never-started checks are
 * re-run directly (bounded once per head) and never handed to the
 * CI-fix agent, while a real failure still is.
 *
 * Uses Australian English throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type CiCheckScanOptions,
  findFailedCiChecks,
} from "../lib/pr_maintenance.ts";
import {
  classifyRedChecks,
  rerunFailedJobsOfCheck,
  rerunInfrastructureChecks,
} from "../lib/ci_infrastructure_rerun.ts";
import {
  buildCiRerunRefusalMarker,
  collectFleetCiFixMarkers,
  type FleetCiFixMarkers,
} from "../lib/ci_fix_attempt_markers.ts";
import { repoCheckoutPath } from "../lib/repo_checkout_path.ts";
import { fakeGithubGraphQL } from "./support/github_graphql_fake.ts";
import type { Logger } from "../types.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const REPO = "org/repo";
const PR_NUMBER = 42;
const HEAD_SHA = "a".repeat(40);
const HEAD_SHA_2 = "b".repeat(40);

/** An empty marker tally, as a fresh comment read yields (Issue #2919). */
function emptyFleetMarkers(): FleetCiFixMarkers {
  return {
    attempts: new Map(),
    unverifiedBaseHolds: new Map(),
    deferrals: new Map(),
    humanGates: new Map(),
    infraReruns: new Map(),
    rerunRefusals: new Map(),
    rerunFallbacks: new Map(),
    fleetResolved: true,
    ignoredOutsideFleet: 0,
  };
}

/**
 * The NEAT-AI-Backpropagation `ci-required` shape: an `if: always()`
 * aggregator that needs `validation`, so it fails for real whenever that
 * job is cancelled.
 */
const CI_YML_WITH_AGGREGATOR = `name: CI
on:
  pull_request:
jobs:
  validation:
    name: Project Validation
    runs-on: ubuntu-latest
    steps:
      - run: echo validate
  ci-required:
    name: CI Required Checks
    if: always()
    needs: [validation]
    runs-on: ubuntu-latest
    steps:
      - run: echo gate
`;

/** A recording logger that also captures skipReasons and warn/info calls. */
function makeRecordingLogger(): Logger & {
  skips: string[];
  warns: string[];
  infos: string[];
  errors: string[];
} {
  const skips: string[] = [];
  const warns: string[] = [];
  const infos: string[] = [];
  const errors: string[] = [];
  return {
    skips,
    warns,
    infos,
    errors,
    info: (message: string) => void infos.push(message),
    warn: (message: string) => void warns.push(message),
    error: (message: string) => void errors.push(message),
    debug: () => {},
    security: () => {},
    skipReason: (code: string, details: string) =>
      void skips.push(`${code}: ${details}`),
    timing: () => {},
    scanSummary: () => {},
    workerSummary: () => {},
  };
}

/** A job table keyed by check-run/job id. */
interface JobRow {
  id: number;
  run_id: number;
  conclusion: string;
  steps: Array<{ name: string; conclusion: string }>;
}

/**
 * Read the `.conclusion == "…"` alternatives out of a `--jq` argument, the
 * way the real `gh api … --jq 'select(...)'` filter would see them — so a
 * stub honouring this actually exercises the conclusions the caller asked
 * for, rather than ignoring the filter and returning its own fixed list
 * (PR #2918 review: the bypassed filter let a reverted `RED_CHECK_CONCLUSIONS`
 * stay green here while the real #2914 regression returned).
 */
function jqConclusions(args: string[]): Set<string> | null {
  const jqIndex = args.indexOf("--jq");
  if (jqIndex === -1) return null;
  const clause = args[jqIndex + 1] ?? "";
  const wanted = new Set<string>();
  for (const m of clause.matchAll(/\.conclusion\s*==\s*"([^"]+)"/g)) {
    wanted.add(m[1] as string);
  }
  return wanted.size > 0 ? wanted : null;
}

/**
 * A `gh` stub modelling: `pr list` (one PR), `api graphql` failing (forces
 * REST fallback), the REST check-runs endpoint filtered by the `--jq`
 * clause the caller actually passed, `actions/jobs/<id>` from a job table,
 * `run rerun` recording, the PR-comment read/write the fleet-wide
 * infra-rerun marker lives on (Issue #2919), and `annotations` returning
 * `[]`.
 */
function ghStub(opts: {
  redChecks: Array<{ id: number; name: string; conclusion: string }>;
  jobs: JobRow[];
  reruns: string[][];
  headRefOid?: string;
  rerunError?: (runId: string) => boolean | string;
  /** Shared across stubs so a second scan sees the first scan's marker post. */
  postedComments?: Array<{ id: number; body: string }>;
  /** When set, `pr comment` posts fail with this message. */
  commentError?: string;
  /** Collects the Git Data API calls the fresh-CI fallback makes (#4497). */
  gitApiCalls?: string[][];
}): (args: string[]) => Promise<string> {
  const {
    redChecks,
    jobs,
    reruns,
    headRefOid = HEAD_SHA,
    rerunError,
    commentError,
  } = opts;
  const postedComments = opts.postedComments ?? [];
  let nextCommentId = 1000;
  return (args: string[]) => {
    const key = args.join(" ");
    if (key.includes("issues/42/comments")) {
      return Promise.resolve(JSON.stringify(
        postedComments.map((c) => ({
          id: c.id,
          body: c.body,
          created_at: new Date().toISOString(),
          user: { login: "testbot" },
        })),
      ));
    }
    if (key.includes("pr comment")) {
      if (commentError) return Promise.reject(new Error(commentError));
      const body = args[args.indexOf("--body") + 1] ?? "";
      postedComments.push({ id: nextCommentId++, body });
      return Promise.resolve("");
    }
    if (key.includes("pr list")) {
      return Promise.resolve(JSON.stringify([
        {
          number: PR_NUMBER,
          headRefName: "issue-1-fix",
          headRefOid,
          baseRefName: "main",
        },
      ]));
    }
    if (key.includes("api graphql")) {
      // Force the REST fallback.
      return Promise.resolve("[]");
    }
    if (key.includes("check-runs") && !key.includes("annotations")) {
      // Honour the `--jq` clause the caller passed, mirroring what the
      // real jq `select(...)` would keep.
      const wanted = jqConclusions(args);
      const checks = wanted === null
        ? redChecks
        : redChecks.filter((check) => wanted.has(check.conclusion));
      return Promise.resolve(JSON.stringify(
        checks.map((check) => ({
          id: check.id,
          name: check.name,
          status: "completed",
          conclusion: check.conclusion,
        })),
      ));
    }
    const jobMatch = key.match(/actions\/jobs\/(\d+)/);
    if (jobMatch) {
      const id = Number(jobMatch[1]);
      const job = jobs.find((j) => j.id === id);
      if (job === undefined) {
        return Promise.reject(new Error(`no such job ${id}`));
      }
      return Promise.resolve(JSON.stringify(job));
    }
    if (key.startsWith("run rerun")) {
      reruns.push(args);
      const runId = args[2] ?? "";
      const refusal = rerunError?.(runId);
      if (refusal) {
        return Promise.reject(
          new Error(
            typeof refusal === "string"
              ? refusal
              : `rerun refused for ${runId}`,
          ),
        );
      }
      return Promise.resolve("");
    }
    if (key.includes("annotations")) return Promise.resolve("[]");
    if (key.includes("/git/")) {
      opts.gitApiCalls?.push(args);
      if (key.includes("git/ref/heads/")) return Promise.resolve(headRefOid);
      if (key.includes("-X POST") && key.includes("git/commits")) {
        return Promise.resolve("d".repeat(40));
      }
      if (key.includes("git/commits/")) {
        return Promise.resolve("c".repeat(40));
      }
      return Promise.resolve("");
    }
    return Promise.resolve("[]");
  };
}

/** Run the real scan against a throwaway state directory. */
async function scan(
  ghFn: (args: string[]) => Promise<string>,
  logger: Logger,
  stateDir: string,
  maxRetries?: number,
) {
  const options: CiCheckScanOptions = {
    githubUser: "testbot",
    repos: [REPO],
    logger,
    isRepoAllowed: () => true,
    isAuthorisedCommenter: () => true,
    ghCommandFn: ghFn,
    stateDir,
    ...(maxRetries === undefined ? {} : { maxRetries }),
  };
  const result = await findFailedCiChecks(options);
  assertEquals(result.ok, true);
  return result.ok ? result.value : null;
}

// ---------------------------------------------------------------------------
// findFailedCiChecks — scan-level tests
// ---------------------------------------------------------------------------

Deno.test("findFailedCiChecks - all cancelled checks are re-run, not handed to CI-fix, one marker per head fleet-wide (Issue #4304)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-" });
  try {
    const reruns: string[][] = [];
    const logger = makeRecordingLogger();
    const posted: Array<{ id: number; body: string }> = [];
    const ghFn = ghStub({
      redChecks: [
        { id: 1, name: "Job A", conclusion: "cancelled" },
        { id: 2, name: "Job B", conclusion: "cancelled" },
        { id: 3, name: "Job C", conclusion: "cancelled" },
      ],
      jobs: [
        { id: 1, run_id: 900, conclusion: "cancelled", steps: [] },
        { id: 2, run_id: 900, conclusion: "cancelled", steps: [] },
        { id: 3, run_id: 901, conclusion: "cancelled", steps: [] },
      ],
      reruns,
      postedComments: posted,
    });

    const found = await scan(ghFn, logger, stateDir);
    assertEquals(found, null);
    assertEquals(reruns.length, 2);
    const rerunRunIds = reruns.map((r) => r[2]).sort();
    assertEquals(rerunRunIds, ["900", "901"]);
    for (const r of reruns) {
      assertEquals(r, ["run", "rerun", r[2] as string, "--repo", REPO]);
    }
    assert(logger.skips.some((s) => s.startsWith("ci-cancelled: ")));
    // The once-per-head record is a fleet-authored marker comment on the
    // pull request, not a file in this host's state directory (Issue #2919).
    assertEquals(posted.length, 1);
    assert(
      posted[0]!.body.includes("vibe-ci-infra-rerun"),
      "the marker must ride in a PR comment",
    );

    // Second scan, a different host (fresh state directory), same head and
    // still cancelled. Issue #4304: it is re-run again rather than left for a
    // person, and the marker already on the PR is not posted a second time.
    const stateDir2 = await Deno.makeTempDir({ prefix: "ci-infra-host2-" });
    try {
      const reruns2: string[][] = [];
      const logger2 = makeRecordingLogger();
      const ghFn2 = ghStub({
        redChecks: [
          { id: 1, name: "Job A", conclusion: "cancelled" },
          { id: 2, name: "Job B", conclusion: "cancelled" },
          { id: 3, name: "Job C", conclusion: "cancelled" },
        ],
        jobs: [
          { id: 1, run_id: 900, conclusion: "cancelled", steps: [] },
          { id: 2, run_id: 900, conclusion: "cancelled", steps: [] },
          { id: 3, run_id: 901, conclusion: "cancelled", steps: [] },
        ],
        reruns: reruns2,
        postedComments: posted,
      });
      const found2 = await scan(ghFn2, logger2, stateDir2);
      assertEquals(found2, null);
      assertEquals(reruns2.map((r) => r[2]).sort(), ["900", "901"]);
      assertEquals(posted.length, 1, "one marker per head, never a second");
      assertEquals(
        logger2.warns.filter((w) => w.includes("a human needs")),
        [],
      );
    } finally {
      await Deno.remove(stateDir2, { recursive: true });
    }
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a never-started failure (zero steps) is re-run, not handed to CI-fix", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-" });
  try {
    const reruns: string[][] = [];
    const logger = makeRecordingLogger();
    const ghFn = ghStub({
      redChecks: [
        { id: 10, name: "Never Started", conclusion: "failure" },
      ],
      jobs: [
        { id: 10, run_id: 950, conclusion: "failure", steps: [] },
      ],
      reruns,
    });

    const found = await scan(ghFn, logger, stateDir);
    assertEquals(found, null);
    assertEquals(reruns.length, 1);
    assertEquals(reruns[0], ["run", "rerun", "950", "--repo", REPO]);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a real failure is returned to the CI-fix lane and never re-run", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-" });
  try {
    const reruns: string[][] = [];
    const logger = makeRecordingLogger();
    const ghFn = ghStub({
      redChecks: [
        { id: 20, name: "Real Failure", conclusion: "failure" },
      ],
      jobs: [
        {
          id: 20,
          run_id: 960,
          conclusion: "failure",
          steps: [{ name: "run tests", conclusion: "failure" }],
        },
      ],
      reruns,
    });

    const found = await scan(ghFn, logger, stateDir);
    assertEquals(found?.checkName, "Real Failure");
    assertEquals(found?.checkId, "20");
    assertEquals(reruns.length, 0);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a real failure's run is not re-run even when a cancelled check shares it; a cancelled check in another run is", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-" });
  try {
    const reruns: string[][] = [];
    const logger = makeRecordingLogger();
    const ghFn = ghStub({
      redChecks: [
        { id: 30, name: "Real Failure", conclusion: "failure" },
        { id: 31, name: "Cancelled In Same Run", conclusion: "cancelled" },
        { id: 32, name: "Cancelled Elsewhere", conclusion: "cancelled" },
      ],
      jobs: [
        {
          id: 30,
          run_id: 900,
          conclusion: "failure",
          steps: [{ name: "run tests", conclusion: "failure" }],
        },
        { id: 31, run_id: 900, conclusion: "cancelled", steps: [] },
        { id: 32, run_id: 901, conclusion: "cancelled", steps: [] },
      ],
      reruns,
    });

    const found = await scan(ghFn, logger, stateDir);
    assertEquals(found?.checkName, "Real Failure");
    assertEquals(reruns.length, 1);
    assertEquals(reruns[0], ["run", "rerun", "901", "--repo", REPO]);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a new head sha re-runs again (bound is per head)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-" });
  try {
    const reruns: string[][] = [];
    const logger = makeRecordingLogger();
    const posted: Array<{ id: number; body: string }> = [];
    const ghFn = ghStub({
      redChecks: [{ id: 1, name: "Job A", conclusion: "cancelled" }],
      jobs: [{ id: 1, run_id: 900, conclusion: "cancelled", steps: [] }],
      reruns,
      headRefOid: HEAD_SHA,
      postedComments: posted,
    });
    await scan(ghFn, logger, stateDir);
    assertEquals(reruns.length, 1);

    // The marker the first scan posted names the old head, so a new head
    // must re-run again.
    const reruns2: string[][] = [];
    const logger2 = makeRecordingLogger();
    const ghFn2 = ghStub({
      redChecks: [{ id: 1, name: "Job A", conclusion: "cancelled" }],
      jobs: [{ id: 1, run_id: 900, conclusion: "cancelled", steps: [] }],
      reruns: reruns2,
      headRefOid: HEAD_SHA_2,
      postedComments: posted,
    });
    await scan(ghFn2, logger2, stateDir);
    assertEquals(reruns2.length, 1);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a rerun that throws is logged at warn, and the next scan tries again", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-" });
  try {
    const reruns: string[][] = [];
    const logger = makeRecordingLogger();
    const posted: Array<{ id: number; body: string }> = [];
    const ghFn = ghStub({
      redChecks: [{ id: 1, name: "Job A", conclusion: "cancelled" }],
      jobs: [{ id: 1, run_id: 900, conclusion: "cancelled", steps: [] }],
      reruns,
      rerunError: () => true,
      postedComments: posted,
    });

    const found = await scan(ghFn, logger, stateDir);
    assertEquals(found, null);
    assertEquals(reruns.length, 1);
    assert(logger.warns.some((w) => w.includes("Could not re-run")));

    // No marker comment was posted on total failure — the next scan tries
    // again.
    assertEquals(posted.length, 0);
    const reruns2: string[][] = [];
    const logger2 = makeRecordingLogger();
    const ghFn2 = ghStub({
      redChecks: [{ id: 1, name: "Job A", conclusion: "cancelled" }],
      jobs: [{ id: 1, run_id: 900, conclusion: "cancelled", steps: [] }],
      reruns: reruns2,
      postedComments: posted,
    });
    const found2 = await scan(ghFn2, logger2, stateDir);
    assertEquals(found2, null);
    assertEquals(reruns2.length, 1);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a marker post that fails is logged at error, and the next scan re-runs the head", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-" });
  try {
    const reruns: string[][] = [];
    const logger = makeRecordingLogger();
    const posted: Array<{ id: number; body: string }> = [];
    const ghFn = ghStub({
      redChecks: [{ id: 1, name: "Job A", conclusion: "cancelled" }],
      jobs: [{ id: 1, run_id: 900, conclusion: "cancelled", steps: [] }],
      reruns,
      postedComments: posted,
      commentError: "comments api down",
    });

    const found = await scan(ghFn, logger, stateDir);
    assertEquals(found, null);
    assertEquals(reruns.length, 1, "the rerun itself must still happen");
    assert(
      logger.errors.some((e) => e.includes("Could not post the infra-rerun")),
      `a failed marker post must be logged at error, got: ${
        logger.errors.join(" | ")
      }`,
    );

    // The marker never landed on the PR, so the next scan re-runs the head.
    assertEquals(posted.length, 0);
    const reruns2: string[][] = [];
    const logger2 = makeRecordingLogger();
    const ghFn2 = ghStub({
      redChecks: [{ id: 1, name: "Job A", conclusion: "cancelled" }],
      jobs: [{ id: 1, run_id: 900, conclusion: "cancelled", steps: [] }],
      reruns: reruns2,
      postedComments: posted,
    });
    const found2 = await scan(ghFn2, logger2, stateDir);
    assertEquals(found2, null);
    assertEquals(reruns2.length, 1);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a permanently refused run is not retried by a later scan (Issue #4497)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-refused-" });
  try {
    const posted: Array<{ id: number; body: string }> = [];
    const firstReruns: string[][] = [];
    const permanentRefusal =
      "gh command failed (exit 1): run 900 cannot be rerun; This workflow run cannot be retried";
    const firstLogger = makeRecordingLogger();
    const firstScan = await scan(
      ghStub({
        redChecks: [{ id: 1, name: "Job A", conclusion: "cancelled" }],
        jobs: [{ id: 1, run_id: 900, conclusion: "cancelled", steps: [] }],
        reruns: firstReruns,
        rerunError: () => permanentRefusal,
        postedComments: posted,
      }),
      firstLogger,
      stateDir,
    );

    const secondReruns: string[][] = [];
    const secondLogger = makeRecordingLogger();
    const secondScan = await scan(
      ghStub({
        redChecks: [{ id: 1, name: "Job A", conclusion: "cancelled" }],
        jobs: [{ id: 1, run_id: 900, conclusion: "cancelled", steps: [] }],
        reruns: secondReruns,
        postedComments: posted,
      }),
      secondLogger,
      stateDir,
    );

    assertEquals(firstScan, null);
    assertEquals(secondScan, null);
    assertEquals(firstReruns.length, 1);
    assertEquals(secondReruns.length, 0);
    assertEquals(
      firstLogger.warns.filter((message) =>
        message.includes("permanently refused")
      )
        .length,
      1,
    );
    assertEquals(
      secondLogger.warns.filter((message) =>
        message.includes("permanently refused")
      )
        .length,
      0,
    );
    assert(
      posted.some((comment) => comment.body.includes("vibe-ci-rerun-refused")),
      "the refusal marker must be persisted on the PR",
    );
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - permanent refusal markers reach the maintenance caller on later scans (Issue #4497)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-refused-" });
  try {
    const posted: Array<{ id: number; body: string }> = [];
    const firstReruns: string[][] = [];
    const permanentRefusal =
      "gh command failed (exit 1): run 900 cannot be rerun; This workflow run cannot be retried";
    await scan(
      ghStub({
        redChecks: [{ id: 1, name: "Job A", conclusion: "cancelled" }],
        jobs: [{ id: 1, run_id: 900, conclusion: "cancelled", steps: [] }],
        reruns: firstReruns,
        rerunError: () => permanentRefusal,
        postedComments: posted,
      }),
      makeRecordingLogger(),
      stateDir,
    );

    const secondReruns: string[][] = [];
    await scan(
      ghStub({
        redChecks: [{ id: 1, name: "Job A", conclusion: "cancelled" }],
        jobs: [{ id: 1, run_id: 900, conclusion: "cancelled", steps: [] }],
        reruns: secondReruns,
        postedComments: posted,
      }),
      makeRecordingLogger(),
      stateDir,
    );

    assertEquals(firstReruns.length, 1);
    assertEquals(secondReruns.length, 0);
    assert(
      posted.some((comment) => comment.body.includes("vibe-ci-rerun-refused")),
      "the maintenance scan must persist a refusal marker",
    );
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - exhausted check caller honours a persisted refusal marker and requests fresh CI once (Issue #4497)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-cap-refused-" });
  try {
    await Deno.writeTextFile(`${stateDir}/org_repo_1.retries`, "3");
    const posted = [{
      id: 900,
      body: buildCiRerunRefusalMarker({ repo: REPO, runId: 901 }),
    }];
    const reruns: string[][] = [];
    const gitApiCalls: string[][] = [];
    const stubOptions = {
      redChecks: [{ id: 1, name: "Job A", conclusion: "failure" }],
      jobs: [{
        id: 1,
        run_id: 901,
        conclusion: "failure",
        steps: [{ name: "tests", conclusion: "failure" }],
      }],
      reruns,
      postedComments: posted,
      gitApiCalls,
    };
    const firstLogger = makeRecordingLogger();
    const result = await scan(ghStub(stubOptions), firstLogger, stateDir, 3);

    assertEquals(result, null);
    assertEquals(reruns, []);
    // An already-refused run is skipped without a WARN on any pass.
    assertEquals(
      firstLogger.warns.filter((m) => m.includes("exceeded max retries")),
      [],
    );
    // The refused run still yields fresh CI: one empty commit, fast-forward.
    const patches = gitApiCalls.filter((args) => args.includes("PATCH"));
    assertEquals(patches.length, 1);
    assert(patches[0]?.includes("force=false"));
    assert(
      posted.some((c) => c.body.includes("vibe-ci-rerun-fallback")),
      "the fallback marker must be persisted before the push",
    );

    // A later scan finds the fallback marker and does not push again.
    gitApiCalls.length = 0;
    await scan(ghStub(stubOptions), makeRecordingLogger(), stateDir, 3);
    assertEquals(gitApiCalls.filter((a) => a.includes("PATCH")), []);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - an exhausted check refused for the first time warns once and requests fresh CI (Issue #4497)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-cap-first-" });
  try {
    await Deno.writeTextFile(`${stateDir}/org_repo_1.retries`, "3");
    const gitApiCalls: string[][] = [];
    const logger = makeRecordingLogger();
    await scan(
      ghStub({
        redChecks: [{ id: 1, name: "Job A", conclusion: "failure" }],
        jobs: [{
          id: 1,
          run_id: 902,
          conclusion: "failure",
          steps: [{ name: "tests", conclusion: "failure" }],
        }],
        reruns: [],
        rerunError: () =>
          "gh command failed (exit 1): This workflow run cannot be retried",
        gitApiCalls,
      }),
      logger,
      stateDir,
      3,
    );
    assertEquals(
      logger.warns.filter((m) => m.includes("exceeded max retries")).length,
      1,
    );
    assertEquals(gitApiCalls.filter((a) => a.includes("PATCH")).length, 1);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a refused infrastructure run requests fresh CI once per head (Issue #4497)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-fresh-" });
  try {
    const posted: Array<{ id: number; body: string }> = [];
    const gitApiCalls: string[][] = [];
    const stubOptions = {
      redChecks: [{ id: 1, name: "Job A", conclusion: "cancelled" }],
      jobs: [{ id: 1, run_id: 900, conclusion: "cancelled", steps: [] }],
      reruns: [] as string[][],
      rerunError: () => "This workflow run cannot be retried",
      postedComments: posted,
      gitApiCalls,
    };
    await scan(ghStub(stubOptions), makeRecordingLogger(), stateDir);
    assertEquals(gitApiCalls.filter((a) => a.includes("PATCH")).length, 1);
    await scan(ghStub(stubOptions), makeRecordingLogger(), stateDir);
    assertEquals(gitApiCalls.filter((a) => a.includes("PATCH")).length, 1);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a cancelled check is re-run via the batched GraphQL path, not only the REST fallback", async () => {
  // Regression for the PR #2918 review: every other test here forces the
  // GraphQL call to fail so `buildFailedCheckRunsLookup` falls back to
  // REST, which never exercises `RED_CHECK_CONCLUSIONS` flowing through
  // `fetchFailedCheckRunsBatch` → `rollupToFailedCheckRuns` on the
  // production path. This drives a real (successful) GraphQL rollup with
  // an uppercase `CANCELLED` check run instead.
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-gql-" });
  try {
    const reruns: string[][] = [];
    const logger = makeRecordingLogger();
    const { gh: graphqlGh } = fakeGithubGraphQL({
      owner: "org",
      name: "repo",
      pullRequests: {
        [PR_NUMBER]: {
          headOid: HEAD_SHA,
          rollupState: "FAILURE",
          contexts: [{
            kind: "checkRun",
            databaseId: 1,
            name: "Job A",
            status: "COMPLETED",
            conclusion: "CANCELLED",
          }],
        },
      },
    });
    const jobs: JobRow[] = [
      { id: 1, run_id: 900, conclusion: "cancelled", steps: [] },
    ];
    const ghFn = (args: string[]): Promise<string> => {
      const key = args.join(" ");
      if (key.includes("pr list")) {
        return Promise.resolve(JSON.stringify([{
          number: PR_NUMBER,
          headRefName: "issue-1-fix",
          headRefOid: HEAD_SHA,
          baseRefName: "main",
        }]));
      }
      if (key.includes("api graphql")) return graphqlGh(args);
      const jobMatch = key.match(/actions\/jobs\/(\d+)/);
      if (jobMatch) {
        const id = Number(jobMatch[1]);
        const job = jobs.find((j) => j.id === id);
        if (job === undefined) {
          return Promise.reject(new Error(`no such job ${id}`));
        }
        return Promise.resolve(JSON.stringify(job));
      }
      if (key.startsWith("run rerun")) {
        reruns.push(args);
        return Promise.resolve("");
      }
      if (key.includes("annotations")) return Promise.resolve("[]");
      return Promise.resolve("[]");
    };

    const found = await scan(ghFn, logger, stateDir);
    assertEquals(found, null);
    assertEquals(reruns.length, 1);
    assertEquals(reruns[0], ["run", "rerun", "900", "--repo", REPO]);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a cancelled job plus its same-run aggregator is re-run once, not stranded", async () => {
  // Regression for the PR #2918 review: the aggregator ran and failed for
  // real (non-zero steps), so classifyRedChecks used to put its run id in
  // codeRunIds — which made rerunInfrastructureChecks skip the cancelled
  // job's run "left for the CI-fix fix-push" — while the #1878 aggregator
  // filter separately dropped the aggregator itself. Neither lane acted.
  const workDir = await Deno.makeTempDir({ prefix: "ci-infra-agg-" });
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-agg-state-" });
  try {
    const checkout = repoCheckoutPath(workDir, REPO);
    await Deno.mkdir(`${checkout}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${checkout}/.github/workflows/ci.yml`,
      CI_YML_WITH_AGGREGATOR,
    );

    const reruns: string[][] = [];
    const logger = makeRecordingLogger();
    const skips = logger.skips;
    const ghFn = ghStub({
      redChecks: [
        { id: 1, name: "Project Validation", conclusion: "cancelled" },
        { id: 2, name: "CI Required Checks", conclusion: "failure" },
      ],
      jobs: [
        { id: 1, run_id: 900, conclusion: "cancelled", steps: [] },
        {
          id: 2,
          run_id: 900,
          conclusion: "failure",
          steps: [{ name: "echo gate", conclusion: "failure" }],
        },
      ],
      reruns,
    });

    const options: CiCheckScanOptions = {
      githubUser: "testbot",
      repos: [REPO],
      logger,
      isRepoAllowed: () => true,
      isAuthorisedCommenter: () => true,
      ghCommandFn: ghFn,
      workDir,
      stateDir,
    };
    const result = await findFailedCiChecks(options);
    assertEquals(result.ok, true);
    const found = result.ok ? result.value : null;

    // Neither check is stranded: the run is re-run once, and nothing is
    // handed to the CI-fix agent for a job that ran none of the repo's code.
    assertEquals(found, null);
    assertEquals(reruns.length, 1);
    assertEquals(reruns[0], ["run", "rerun", "900", "--repo", REPO]);
    assert(skips.some((s) => s.startsWith("ci-cancelled: ")));
    assert(skips.some((s) => s.includes("CI Required Checks (aggregator)")));
  } finally {
    await Deno.remove(workDir, { recursive: true });
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a same-run real failure the aggregator does not need is never re-run alongside it", async () => {
  // Regression for the PR #2918 review: the second aggregator pass used
  // to delete the aggregator's run id from `codeRunIds` unconditionally,
  // even though `Lint` — a genuine failure the aggregator does not
  // `need` — shares that same run. That stripped the run's protection
  // and re-ran it, wasting an Actions run and racing the CI-fix fix-push
  // that `Lint` was about to trigger.
  const workDir = await Deno.makeTempDir({ prefix: "ci-infra-agg2-" });
  const stateDir = await Deno.makeTempDir({ prefix: "ci-infra-agg2-state-" });
  try {
    const checkout = repoCheckoutPath(workDir, REPO);
    await Deno.mkdir(`${checkout}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${checkout}/.github/workflows/ci.yml`,
      CI_YML_WITH_AGGREGATOR,
    );

    const reruns: string[][] = [];
    const logger = makeRecordingLogger();
    const ghFn = ghStub({
      redChecks: [
        { id: 1, name: "Project Validation", conclusion: "cancelled" },
        { id: 2, name: "Lint", conclusion: "failure" },
        { id: 3, name: "CI Required Checks", conclusion: "failure" },
      ],
      jobs: [
        { id: 1, run_id: 900, conclusion: "cancelled", steps: [] },
        {
          id: 2,
          run_id: 900,
          conclusion: "failure",
          steps: [{ name: "run lint", conclusion: "failure" }],
        },
        {
          id: 3,
          run_id: 900,
          conclusion: "failure",
          steps: [{ name: "echo gate", conclusion: "failure" }],
        },
      ],
      reruns,
    });

    const options: CiCheckScanOptions = {
      githubUser: "testbot",
      repos: [REPO],
      logger,
      isRepoAllowed: () => true,
      isAuthorisedCommenter: () => true,
      ghCommandFn: ghFn,
      workDir,
      stateDir,
    };
    const result = await findFailedCiChecks(options);
    assertEquals(result.ok, true);
    const found = result.ok ? result.value : null;

    // The run is left alone — Lint is a genuine failure sharing it — and
    // Lint itself is handed to the CI-fix lane.
    assertEquals(reruns.length, 0);
    assertEquals(found?.checkName, "Lint");
  } finally {
    await Deno.remove(workDir, { recursive: true });
    await Deno.remove(stateDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// classifyRedChecks — direct unit tests
// ---------------------------------------------------------------------------

Deno.test("classifyRedChecks - cancelled check whose job lookup throws is infrastructure with runId null, and warns", async () => {
  const logger = makeRecordingLogger();
  const ghFn = (_args: string[]) => Promise.reject(new Error("boom"));
  const result = await classifyRedChecks({
    repo: REPO,
    checks: [{
      id: 1,
      name: "Job A",
      status: "completed",
      conclusion: "cancelled",
    }],
    ghCommandFn: ghFn,
    logger,
  });
  assertEquals(result.code, []);
  assertEquals(result.infrastructure.length, 1);
  assertEquals(result.infrastructure[0]?.reason, "cancelled");
  assertEquals(result.infrastructure[0]?.runId, null);
  assert(logger.warns.some((w) => w.includes("Job A")));
});

Deno.test("classifyRedChecks - failing check whose job lookup throws stays on the code route", async () => {
  const logger = makeRecordingLogger();
  const ghFn = (_args: string[]) => Promise.reject(new Error("boom"));
  const result = await classifyRedChecks({
    repo: REPO,
    checks: [{
      id: 2,
      name: "Job B",
      status: "completed",
      conclusion: "failure",
    }],
    ghCommandFn: ghFn,
    logger,
  });
  assertEquals(result.infrastructure, []);
  assertEquals(result.code.length, 1);
  assertEquals(result.code[0]?.name, "Job B");
});

// ---------------------------------------------------------------------------
// rerunInfrastructureChecks — direct unit test for the head-sha guard
// ---------------------------------------------------------------------------

Deno.test("rerunInfrastructureChecks - refuses an invalid head sha and reruns nothing", async () => {
  const logger = makeRecordingLogger();
  const reruns: string[][] = [];
  const ghFn = (args: string[]) => {
    reruns.push(args);
    return Promise.resolve("");
  };
  const result = await rerunInfrastructureChecks({
    repo: REPO,
    prNumber: PR_NUMBER,
    headSha: "not-a-sha",
    infrastructure: [{
      id: 1,
      name: "Job A",
      reason: "cancelled",
      runId: 900,
    }],
    codeRunIds: new Set(),
    fleetMarkers: emptyFleetMarkers(),
    ghCommandFn: ghFn,
    logger,
  });
  assertEquals(result, []);
  assertEquals(reruns.length, 0);
  assert(logger.warns.length > 0);
});

Deno.test("rerunInfrastructureChecks - an unevaluable fleet bound stands the rerun down, logged at error (Issue #2919)", async () => {
  const logger = makeRecordingLogger();
  const reruns: string[][] = [];
  const ghFn = (args: string[]) => {
    reruns.push(args);
    return Promise.resolve("");
  };
  const result = await rerunInfrastructureChecks({
    repo: REPO,
    prNumber: PR_NUMBER,
    headSha: HEAD_SHA,
    infrastructure: [{
      id: 1,
      name: "Job A",
      reason: "cancelled",
      runId: 900,
    }],
    codeRunIds: new Set(),
    fleetMarkers: { ...emptyFleetMarkers(), fleetResolved: false },
    ghCommandFn: ghFn,
    logger,
  });
  assertEquals(result, []);
  assertEquals(reruns.length, 0);
  assert(
    logger.errors.some((e) => e.includes("bound cannot be evaluated")),
    `an unevaluable bound must be logged at error, got: ${
      logger.errors.join(" | ")
    }`,
  );
});

Deno.test("rerunInfrastructureChecks - permanent refusal is remembered across scans", async () => {
  const logger = makeRecordingLogger();
  const calls: string[][] = [];
  const comments: Array<{ id: number; body: string }> = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "run" && args[1] === "rerun") {
      return Promise.reject(
        new Error(
          "gh command failed (exit 1): This workflow run cannot be retried",
        ),
      );
    }
    if (args[0] === "pr" && args[1] === "comment") {
      comments.push({
        id: comments.length + 1,
        body: args[args.indexOf("--body") + 1] ?? "",
      });
      return Promise.resolve("");
    }
    return Promise.resolve("");
  };
  const options = {
    repo: REPO,
    prNumber: PR_NUMBER,
    headSha: HEAD_SHA,
    infrastructure: [{
      id: 1,
      name: "Job A",
      reason: "cancelled" as const,
      runId: 901,
    }],
    codeRunIds: new Set<number>(),
    ghCommandFn: gh,
    logger,
  };
  await rerunInfrastructureChecks({
    ...options,
    fleetMarkers: emptyFleetMarkers(),
  });
  const freshMarkers = collectFleetCiFixMarkers(
    comments.map((entry) => ({
      ...entry,
      author: "testbot",
      createdAt: "2026-10-31T00:00:00Z",
    })),
    ["testbot"],
    () => {},
  );
  await rerunInfrastructureChecks({ ...options, fleetMarkers: freshMarkers });

  assertEquals(calls.filter((args) => args[0] === "run").length, 1);
  assertEquals(
    comments.some((entry) => entry.body.includes("vibe-ci-rerun-refused")),
    true,
  );
  assertEquals(
    logger.warns.filter((message) => message.includes("permanently refused"))
      .length,
    1,
  );
});

Deno.test("rerunInfrastructureChecks - refusal marker persistence failure is explicit and retryable", async () => {
  const logger = makeRecordingLogger();
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "run" && args[1] === "rerun") {
      return Promise.reject(
        new Error("This workflow run cannot be retried"),
      );
    }
    if (args[0] === "pr" && args[1] === "comment") {
      return Promise.reject(new Error("comment write unavailable"));
    }
    return Promise.resolve("");
  };
  const options = {
    repo: REPO,
    prNumber: PR_NUMBER,
    headSha: HEAD_SHA,
    infrastructure: [{
      id: 1,
      name: "Job A",
      reason: "cancelled" as const,
      runId: 902,
    }],
    codeRunIds: new Set<number>(),
    fleetMarkers: emptyFleetMarkers(),
    ghCommandFn: gh,
    logger,
  };

  await rerunInfrastructureChecks(options);
  await rerunInfrastructureChecks(options);

  assertEquals(calls.filter((args) => args[0] === "run").length, 2);
  assertEquals(
    logger.errors.filter((message) =>
      message.includes("Could not persist permanent rerun refusal") &&
      message.includes("comment write unavailable")
    ).length,
    2,
  );
});

// ---------------------------------------------------------------------------
// rerunInfrastructureChecks — runs that a newer run has replaced
// ---------------------------------------------------------------------------

/** One entry of the head's workflow-run listing. */
function headRun(id: number, over: Record<string, unknown> = {}) {
  return {
    id,
    workflow_id: 7,
    event: "pull_request",
    head_branch: "feature",
    pull_requests: [{ number: PR_NUMBER }],
    ...over,
  };
}

/** Re-run cancelled runs `runIds` against a head carrying `listing`. */
async function rerunWithHeadRuns(
  runIds: number[],
  listing: string,
  fleetMarkers = emptyFleetMarkers(),
) {
  const logger = makeRecordingLogger();
  const calls: string[][] = [];
  const result = await rerunInfrastructureChecks({
    repo: REPO,
    prNumber: PR_NUMBER,
    headSha: HEAD_SHA,
    infrastructure: runIds.map((runId) => ({
      id: runId,
      name: `Job of ${runId}`,
      reason: "cancelled" as const,
      runId,
    })),
    codeRunIds: new Set(),
    fleetMarkers,
    branchName: "feature",
    ghCommandFn: (args: string[]) => {
      calls.push(args);
      return Promise.resolve(
        args[1]?.includes("/actions/runs?head_sha=") ? listing : "",
      );
    },
    logger,
  });
  return { result, calls, logger };
}

Deno.test("rerunInfrastructureChecks - a run a newer run replaced is not re-run", async () => {
  const { result, calls } = await rerunWithHeadRuns(
    [900],
    JSON.stringify({ workflow_runs: [headRun(901), headRun(900)] }),
  );
  assertEquals(result, []);
  // Nothing but the read: no re-run, no marker comment, no empty commit.
  assertEquals(calls.length, 1);
});

Deno.test("rerunInfrastructureChecks - of two cancelled runs only the newest is re-run", async () => {
  const { result } = await rerunWithHeadRuns(
    [900, 901],
    JSON.stringify({ workflow_runs: [headRun(900), headRun(901)] }),
  );
  assertEquals(result, [901]);
});

Deno.test("rerunInfrastructureChecks - a run nothing equivalent replaced is still re-run", async () => {
  for (
    const other of [
      headRun(899),
      headRun(901, { workflow_id: 8 }),
      headRun(901, { event: "push" }),
      headRun(901, { head_branch: "other" }),
      headRun(901, { pull_requests: [{ number: PR_NUMBER + 1 }] }),
    ]
  ) {
    const { result } = await rerunWithHeadRuns(
      [900],
      JSON.stringify({ workflow_runs: [headRun(900), other] }),
    );
    assertEquals(result, [900], JSON.stringify(other));
  }
});

Deno.test("rerunInfrastructureChecks - an unreadable run listing re-runs as before, and warns", async () => {
  for (const listing of ["", "{}", "not json"]) {
    const { result, logger } = await rerunWithHeadRuns([900], listing);
    assertEquals(result, [900]);
    assert(logger.warns.some((w) => w.includes("newer runs")));
  }
});

// ---------------------------------------------------------------------------
// Startup-failed Actions suites (Issue #4347)
// ---------------------------------------------------------------------------

const SUITE_ID = 77;

/** The `pr list` answer every scan below starts from. */
const PR_LIST = JSON.stringify([{
  number: PR_NUMBER,
  headRefName: "issue-1-fix",
  headRefOid: HEAD_SHA,
  baseRefName: "main",
}]);

Deno.test("findFailedCiChecks - a green run plus a zero-run startup_failure suite is handed to CI-fix (Issue #4347)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-suite-gql-" });
  try {
    const { gh: graphqlGh } = fakeGithubGraphQL({
      owner: "org",
      name: "repo",
      pullRequests: {
        [PR_NUMBER]: {
          headOid: HEAD_SHA,
          rollupState: "SUCCESS",
          contexts: [{
            kind: "checkRun",
            databaseId: 1,
            name: "build",
            status: "COMPLETED",
            conclusion: "SUCCESS",
          }],
          checkSuites: [{
            databaseId: SUITE_ID,
            appSlug: "github-actions",
            status: "COMPLETED",
            conclusion: "STARTUP_FAILURE",
          }],
        },
      },
    });
    const ghFn = (args: string[]): Promise<string> => {
      const key = args.join(" ");
      if (key.includes("pr list")) return Promise.resolve(PR_LIST);
      if (key.includes("api graphql")) return graphqlGh(args);
      return Promise.resolve("[]");
    };

    const found = await scan(ghFn, makeRecordingLogger(), stateDir);
    assert(found !== null);
    assertEquals(found.checkId, `suite-${SUITE_ID}`);
    assertEquals(
      found.checkName,
      "GitHub Actions workflow startup failure",
    );
    assertEquals(found.prNumber, PR_NUMBER);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a startup_failure suite is named after its workflow file (Issue #4347)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-suite-named-" });
  try {
    const { gh: graphqlGh } = fakeGithubGraphQL({
      owner: "org",
      name: "repo",
      pullRequests: {
        [PR_NUMBER]: {
          headOid: HEAD_SHA,
          rollupState: "SUCCESS",
          contexts: [],
          checkSuites: [{
            databaseId: SUITE_ID,
            appSlug: "github-actions",
            status: "COMPLETED",
            conclusion: "STARTUP_FAILURE",
            workflowName: "actionlint",
            workflowPath: ".github/workflows/actionlint.yml",
            runUrl: "https://github.com/org/repo/actions/runs/99",
          }],
        },
      },
    });
    const ghFn = (args: string[]): Promise<string> => {
      const key = args.join(" ");
      if (key.includes("pr list")) return Promise.resolve(PR_LIST);
      if (key.includes("api graphql")) return graphqlGh(args);
      return Promise.resolve("[]");
    };
    const found = await scan(ghFn, makeRecordingLogger(), stateDir);
    assert(found !== null);
    assertEquals(
      found.checkName,
      "actionlint (.github/workflows/actionlint.yml)",
    );
    assertStringIncludes(
      atob(found.encodedAnnotations),
      "https://github.com/org/repo/actions/runs/99",
    );
    assertStringIncludes(
      atob(found.encodedAnnotations),
      ".github/workflows/actionlint.yml",
    );
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - the REST fallback also hands a zero-run startup_failure suite to CI-fix (Issue #4347)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-suite-rest-" });
  try {
    const calls: string[] = [];
    const ghFn = (args: string[]): Promise<string> => {
      const key = args.join(" ");
      calls.push(key);
      if (key.includes("pr list")) return Promise.resolve(PR_LIST);
      if (key.includes("api graphql")) {
        return Promise.reject(new Error("GraphQL error"));
      }
      if (key.includes("/check-suites")) {
        return Promise.resolve(`[${SUITE_ID}]`);
      }
      return Promise.resolve("[]");
    };

    const found = await scan(ghFn, makeRecordingLogger(), stateDir);
    assert(found !== null);
    assertEquals(found.checkId, `suite-${SUITE_ID}`);
    assertEquals(
      found.checkName,
      "GitHub Actions workflow startup failure",
    );
    const suiteCall = singleCall(calls, "/check-suites");
    assertEquals(
      suiteCall,
      `api repos/${REPO}/commits/issue-1-fix/check-suites?per_page=100 --jq ` +
        `[.check_suites[] | select(.app.slug == "github-actions" and ` +
        `.status == "completed" and .conclusion == "startup_failure" and ` +
        `.latest_check_runs_count == 0) | .id]`,
    );
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - the REST fallback names the suite after the workflow run (Issue #4347)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-suite-rest-name-" });
  try {
    const ghFn = (args: string[]): Promise<string> => {
      const key = args.join(" ");
      if (key.includes("pr list")) return Promise.resolve(PR_LIST);
      if (key.includes("api graphql")) {
        return Promise.reject(new Error("GraphQL error"));
      }
      if (key.includes("/check-suites")) {
        return Promise.resolve(`[${SUITE_ID}]`);
      }
      if (key.includes("actions/runs")) {
        return Promise.resolve(JSON.stringify({
          name: "actionlint",
          path: ".github/workflows/actionlint.yml",
          html_url: "https://github.com/org/repo/actions/runs/99",
        }));
      }
      return Promise.resolve("[]");
    };
    const found = await scan(ghFn, makeRecordingLogger(), stateDir);
    assert(found !== null);
    assertEquals(
      found.checkName,
      "actionlint (.github/workflows/actionlint.yml)",
    );
    assertStringIncludes(
      atob(found.encodedAnnotations),
      "https://github.com/org/repo/actions/runs/99",
    );
    assertStringIncludes(
      atob(found.encodedAnnotations),
      ".github/workflows/actionlint.yml",
    );
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a green run and no startup-failed suite yields nothing (Issue #4347)", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "ci-suite-none-" });
  try {
    const { gh: graphqlGh } = fakeGithubGraphQL({
      owner: "org",
      name: "repo",
      pullRequests: {
        [PR_NUMBER]: {
          headOid: HEAD_SHA,
          rollupState: "SUCCESS",
          contexts: [],
          checkSuites: [{
            appSlug: "github-actions",
            status: "COMPLETED",
            conclusion: "SUCCESS",
          }],
        },
      },
    });
    const ghFn = (args: string[]): Promise<string> => {
      const key = args.join(" ");
      if (key.includes("pr list")) return Promise.resolve(PR_LIST);
      if (key.includes("api graphql")) return graphqlGh(args);
      return Promise.resolve("[]");
    };
    assertEquals(await scan(ghFn, makeRecordingLogger(), stateDir), null);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

/** The single recorded call containing `needle`. */
function singleCall(calls: string[], needle: string): string {
  const matches = calls.filter((c) => c.includes(needle));
  assertEquals(matches.length, 1);
  return matches[0] as string;
}

Deno.test("findFailedCiChecks - an exhausted startup suite still reaches the fleet-wide repair cap (Issue #4347)", async () => {
  const stateDir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${stateDir}/org_repo_suite-77.retries`, "3");
    const calls: string[] = [];
    const found = await scan(
      (args) => {
        const key = args.join(" ");
        calls.push(key);
        if (key.includes("pr list")) return Promise.resolve(PR_LIST);
        if (key.includes("api graphql")) {
          return Promise.reject(new Error("REST fallback"));
        }
        if (key.includes("/check-suites")) return Promise.resolve("[77]");
        if (key.includes("actions/runs")) {
          return Promise.resolve(JSON.stringify({
            name: "actionlint",
            path: ".github/workflows/actionlint.yml",
            html_url: "https://github.com/org/repo/actions/runs/99",
          }));
        }
        return Promise.resolve("[]");
      },
      makeRecordingLogger(),
      stateDir,
    );
    assert(
      found !== null,
      "a suite with no replacement job must remain actionable",
    );
    assertEquals(found.checkId, "suite-77");
    assertEquals(calls.filter((c) => c.includes("actions/jobs/77")), []);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("startup suite rerun - unavailable workflows and rejected reruns never fall back to a job id (Issue #4347)", async () => {
  for (const unavailable of [true, false]) {
    const calls: string[][] = [];
    const run = await rerunFailedJobsOfCheck({
      repo: REPO,
      prNumber: PR_NUMBER,
      checkId: "suite-77",
      fleetMarkers: emptyFleetMarkers(),
      logger: makeRecordingLogger(),
      ghCommandFn: (args) => {
        calls.push(args);
        if (
          args[0] === "api" &&
          args[1] === `repos/${REPO}/actions/runs?check_suite_id=77`
        ) {
          return Promise.resolve(
            JSON.stringify({
              workflow_runs: unavailable
                ? []
                : [{ id: 99, check_suite_id: 77 }],
            }),
          );
        }
        return Promise.reject(new Error("rerun unavailable"));
      },
    });
    assertEquals(run.outcome, unavailable ? "unresolved" : "transient-failure");
    assertEquals(
      calls.some((args) => args.some((arg) => arg.includes("actions/jobs/"))),
      false,
    );
    assertEquals(
      calls.filter((args) => args[0] === "run"),
      unavailable ? [] : [["run", "rerun", "99", "--repo", REPO]],
    );
  }
});

Deno.test("rerunFailedJobsOfCheck - permanent GitHub refusal is attempted once across freshly loaded marker scans (Issue #4497)", async () => {
  const comments: Array<{ id: number; body: string }> = [];
  const calls: string[][] = [];
  const logger = makeRecordingLogger();
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "api" && args[1] === `repos/${REPO}/actions/jobs/111`) {
      return Promise.resolve(
        JSON.stringify({ run_id: 40637798711, steps: [] }),
      );
    }
    if (args[0] === "run" && args[1] === "rerun") {
      return Promise.reject(
        new Error(
          "gh command failed (exit 1): run 40637798711 cannot be rerun; " +
            "This workflow run cannot be retried (Issue #2914)",
        ),
      );
    }
    if (args[0] === "pr" && args[1] === "comment") {
      comments.push({
        id: comments.length + 1,
        body: args[args.indexOf("--body") + 1] ?? "",
      });
      return Promise.resolve("");
    }
    return Promise.resolve("");
  };

  await rerunFailedJobsOfCheck({
    repo: REPO,
    prNumber: PR_NUMBER,
    checkId: "111",
    fleetMarkers: emptyFleetMarkers(),
    ghCommandFn: gh,
    logger,
  });
  const freshMarkers = collectFleetCiFixMarkers(
    comments.map((entry) => ({
      ...entry,
      author: "testbot",
      createdAt: "2026-10-31T00:00:00Z",
    })),
    ["testbot"],
    () => {},
  );
  await rerunFailedJobsOfCheck({
    repo: REPO,
    prNumber: PR_NUMBER,
    checkId: "111",
    fleetMarkers: freshMarkers,
    ghCommandFn: gh,
    logger,
  });

  assertEquals(calls.filter((args) => args[0] === "run").length, 1);
  assertEquals(
    logger.warns.filter((message) => message.includes("permanently refused"))
      .length,
    1,
  );
  assertEquals(
    comments.some((comment) => comment.body.includes("vibe-ci-rerun-refused")),
    true,
  );
});

Deno.test("rerunFailedJobsOfCheck - transient refusal remains retryable", async () => {
  let attempts = 0;
  const logger = makeRecordingLogger();
  const gh = (args: string[]): Promise<string> => {
    if (args[0] === "api") {
      return Promise.resolve(JSON.stringify({ run_id: 333, steps: [] }));
    }
    if (args[0] === "run") {
      attempts++;
      return Promise.reject(new Error("temporary GitHub API outage"));
    }
    return Promise.resolve("");
  };
  const options = {
    repo: REPO,
    prNumber: PR_NUMBER,
    checkId: "111",
    fleetMarkers: emptyFleetMarkers(),
    ghCommandFn: gh,
    logger,
  };
  assertEquals(
    (await rerunFailedJobsOfCheck(options)).outcome,
    "transient-failure",
  );
  assertEquals(
    (await rerunFailedJobsOfCheck(options)).outcome,
    "transient-failure",
  );
  assertEquals(attempts, 2);
});
