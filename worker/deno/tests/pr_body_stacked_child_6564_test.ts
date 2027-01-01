/**
 * Issue #6564: a child PR for the same issue merged into a parent PR's head
 * branch replaces the summary file. The parent's description is kept and the
 * child's summary is added below it, never rebuilt from the child's alone.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type ReconcilePrBodiesDeps,
  reconcilePrBodyDigests,
} from "../lib/pr_body_reconcile.ts";
import {
  assemblePrBody,
  buildSyncedPrBodyCandidate,
  prSummaryDigest,
  summaryDigestFromBody,
  syncPrBodyFromSummary,
} from "../lib/pr_body_sync.ts";
import {
  assignmentIdFromBody,
  hasGithubClosingReference,
  subAgentTierFromBody,
} from "../lib/pr_body.ts";
import {
  buildBundlePrSection,
  parseBundleMarker,
} from "../lib/issue_bundling.ts";
import { APPLIED_BUMP_NOTE_PREFIX } from "../lib/bump_deps.ts";
import { GITHUB_ISSUE_BODY_MAX_CHARS } from "../lib/idle_task_body_limit.ts";
import { PR_BODY_LENGTH_DEGRADATION_NOTE } from "../lib/pr_body_length.ts";
import { buildWorkerFooter } from "../lib/worker_identity.ts";
import type { Logger } from "../types.ts";

const REPO = "owner/repo";
const PARENT_PR = 7;
const ISSUE = 42;
const FLEET = "fleet-bot";
const BRANCH = "issue-42-fix-thing";
const PARENT_HEAD = "a".repeat(40);
const CHILD_HEAD = "b".repeat(40);
const LATER_HEAD = "c".repeat(40);
const SUMMARY_COMMIT = "d".repeat(40);
const SUMMARY_PATH = "docs/archive/pr-summaries/pr-summary-42.md";
const HEADING = "# Stacked PR #199";
const FOOTER_START = "\n---\n\n🤖 Processed by:";

const PARENT_SUMMARY =
  "## Summary\n\nParent delivered the importer. Closes #42.\n";
const PARENT_V2 = "## Summary\n\nParent rewrote its summary. Closes #42.\n";
const CHILD_SUMMARY =
  "## Summary\n\nChild fixed the importer's rounding. Closes #42.\n";
const CHILD_2_SUMMARY = "## Summary\n\nSecond child added logging.\n";

/** A merged child PR, as `commits/<sha>/pulls` returns it. */
const mergedChild = (number = 199) => ({
  number,
  state: "closed",
  merged_at: "2027-01-01T04:27:51Z",
  base: { ref: BRANCH },
});

/** What GitHub and the PR head hold; edits write back to `body`. */
interface World {
  body: string;
  headSha: string;
  summary: string;
  pulls: unknown;
  commits: unknown;
  files: string[];
  failCommits?: string;
  failPulls?: string;
  edits: number;
  checkouts: number;
  calls: string[][];
  warnings: string[];
}

interface BodyOptions {
  summary?: string;
  extraSections?: string;
  tier?: "haiku" | "sonnet";
  assignmentId?: string;
}

async function parentBody(options: BodyOptions = {}): Promise<string> {
  const summary = options.summary ?? PARENT_SUMMARY;
  return assemblePrBody({
    summaryContent: summary,
    issueNumber: ISSUE,
    issueIdentity: { prRepo: REPO, issueRepo: REPO },
    extraSections: options.extraSections ?? "",
    footer: buildWorkerFooter({ workerName: "worker-a", githubUser: "ghuser" }),
    summaryDigest: await prSummaryDigest(summary),
    subAgentTier: options.tier,
    assignmentId: options.assignmentId,
  });
}

/** The parent PR just after a child merged into its branch. */
async function childMerged(
  body?: string,
  overrides: Partial<World> = {},
): Promise<World> {
  return {
    body: body ?? await parentBody(),
    headSha: CHILD_HEAD,
    summary: CHILD_SUMMARY,
    pulls: [mergedChild()],
    commits: [{ sha: SUMMARY_COMMIT }],
    files: [],
    edits: 0,
    checkouts: 0,
    calls: [],
    warnings: [],
    ...overrides,
  };
}

function loggerFor(world: World): Logger {
  const noop = () => {};
  return {
    info: noop,
    warn: (...args: unknown[]) => {
      world.warnings.push(JSON.stringify(args));
    },
    error: noop,
    debug: noop,
    security: noop,
    skipReason: noop,
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  };
}

function ghFor(world: World) {
  return async (args: string[]): Promise<string> => {
    world.calls.push(args);
    const [command, sub = ""] = args;
    if (command === "pr" && sub === "list") {
      return JSON.stringify([{
        number: PARENT_PR,
        headRefName: BRANCH,
        headRefOid: world.headSha,
        body: world.body,
        author: { login: FLEET },
      }]);
    }
    if (command === "pr" && sub === "view") {
      return JSON.stringify({
        body: world.body,
        files: world.files.map((path) => ({ path })),
        headRefOid: world.headSha,
        headRefName: BRANCH,
      });
    }
    if (command === "pr" && sub === "edit") {
      world.body = await Deno.readTextFile(
        args[args.indexOf("--body-file") + 1]!,
      );
      world.edits += 1;
      return "";
    }
    if (sub === `repos/${REPO}/contents/${SUMMARY_PATH}?ref=${world.headSha}`) {
      return world.summary;
    }
    if (
      sub ===
        `repos/${REPO}/commits?path=${
          encodeURIComponent(SUMMARY_PATH)
        }&sha=${world.headSha}&per_page=1`
    ) {
      if (world.failCommits) throw new Error(world.failCommits);
      return JSON.stringify(world.commits);
    }
    if (sub === `repos/${REPO}/commits/${SUMMARY_COMMIT}/pulls?per_page=100`) {
      if (world.failPulls) throw new Error(world.failPulls);
      return JSON.stringify(world.pulls);
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
}

function gitFor(world: World): ReconcilePrBodiesDeps["runGitCommand"] {
  return (args) => {
    const stdout = args[0] === "rev-parse"
      ? `${world.headSha}\n`
      : args[0] === "diff"
      ? SUMMARY_PATH
      : undefined;
    if (stdout === undefined) {
      return Promise.reject(new Error(`unexpected git: ${args.join(" ")}`));
    }
    return Promise.resolve({
      ok: true,
      value: { code: 0, stdout, stderr: "" },
    });
  };
}

async function checkoutWith(summary: string): Promise<string> {
  const root = await Deno.makeTempDir();
  await Deno.mkdir(`${root}/docs/archive/pr-summaries`, { recursive: true });
  await Deno.writeTextFile(`${root}/${SUMMARY_PATH}`, summary);
  return root;
}

/** One reconcile pass with the real body sync. */
async function reconcile(world: World): Promise<void> {
  await reconcilePrBodyDigests(
    {
      repos: [REPO],
      maintenanceAuthors: [FLEET],
      workerName: "worker-a",
      githubUser: "ghuser",
    },
    {
      runGhCommand: ghFor(world),
      runGitCommand: gitFor(world),
      logger: loggerFor(world),
      inSync: new Map(),
      prepareCheckout: async () => {
        world.checkouts += 1;
        const path = await checkoutWith(world.summary);
        return {
          ok: true,
          value: {
            path,
            cleanup: () => Deno.remove(path, { recursive: true }),
          },
        };
      },
      syncFn: syncPrBodyFromSummary,
    },
  );
}

/** One direct body sync, from a checkout holding `checkoutSummary`. */
async function directSync(world: World, checkoutSummary: string) {
  const repoPath = await checkoutWith(checkoutSummary);
  try {
    return await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PARENT_PR,
        repoPath,
        beforeSha: PARENT_HEAD,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      {
        runGhCommand: ghFor(world),
        runGitCommand: gitFor(world),
        logger: loggerFor(world),
      },
    );
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
}

/** Assert each part appears, in this order. */
function assertInOrder(body: string, parts: string[]): void {
  let from = 0;
  for (const part of parts) {
    const at = body.indexOf(part, from);
    assert(at >= 0, `expected "${part}" after offset ${from} in:\n${body}`);
    from = at + part.length;
  }
}

Deno.test("Issue #6564: a merged child PR's summary is added below the parent's description", async () => {
  const world = await childMerged();
  await reconcile(world);

  assertEquals(world.edits, 1);
  assertInOrder(world.body, [
    "Parent delivered the importer.",
    HEADING,
    "PR #199 was merged into this branch for the same issue. Its own summary follows.",
    "Child fixed the importer's rounding.",
    FOOTER_START,
  ]);
  assertEquals(
    summaryDigestFromBody(world.body),
    await prSummaryDigest(CHILD_SUMMARY),
  );

  world.checkouts = 0;
  await reconcile(world);
  assertEquals(world.edits, 1);
  assertEquals(world.checkouts, 0);
});

Deno.test("Issue #6564: the parent's later rewrite rebuilds the body from its summary", async () => {
  const world = await childMerged();
  await reconcile(world);
  world.headSha = LATER_HEAD;
  world.summary = PARENT_V2;
  world.pulls = [{
    number: PARENT_PR,
    state: "open",
    merged_at: null,
    base: { ref: "main" },
  }];
  await reconcile(world);

  assertEquals(world.edits, 2);
  assertStringIncludes(world.body, "Parent rewrote its summary.");
  assertEquals(world.body.includes(HEADING), false);
  assertEquals(world.body.includes("Child fixed"), false);
  assertEquals(world.body.includes("Parent delivered"), false);
});

Deno.test("Issue #6564: a PR that is not a merged stacked child is rebuilt as before", async () => {
  for (
    const [label, entry] of [
      ["unmerged", { ...mergedChild(), merged_at: null }],
      ["another base", { ...mergedChild(), base: { ref: "main" } }],
      ["the PR itself", mergedChild(PARENT_PR)],
    ] as const
  ) {
    const world = await childMerged(undefined, { pulls: [entry] });
    await reconcile(world);

    assertEquals(world.edits, 1, label);
    assertStringIncludes(world.body, "Child fixed", label);
    assertEquals(world.body.includes("Parent delivered"), false, label);
    assertEquals(world.body.includes("# Stacked PR"), false, label);
  }
});

Deno.test("Issue #6564: a failed lookup leaves the body unchanged and warns with the cause", async () => {
  const cases: Array<[string, Partial<World>, string]> = [
    ["commits read", { failCommits: "HTTP 502 from commits" }, "HTTP 502"],
    ["pulls read", { failPulls: "HTTP 503 from pulls" }, "HTTP 503"],
    ["no commits", { commits: [] }, "No commit SHA returned"],
    [
      "pulls not a list",
      { pulls: { message: "odd" } },
      "did not return a list",
    ],
    ["no base", { pulls: [{ number: 199, merged_at: null }] }, "base.ref"],
    [
      "no number",
      { pulls: [{ merged_at: null, base: { ref: BRANCH } }] },
      "malformed number",
    ],
    [
      "no merged_at",
      { pulls: [{ number: 199, base: { ref: BRANCH } }] },
      "merged_at",
    ],
  ];
  for (const [label, overrides, cause] of cases) {
    const before = await parentBody();
    const world = await childMerged(before, overrides);
    await reconcile(world);

    assertEquals(world.edits, 0, label);
    assertEquals(world.body, before, label);
    const warning = world.warnings.find((w) =>
      w.includes("Could not tell which PR wrote the summary")
    );
    assert(warning, `${label}: expected the warning`);
    assertStringIncludes(warning, cause, label);
  }
});

const MISSING_BLOCK =
  "\n## Acceptance Criteria\n\n- **missing** — export the report — reason: not built\n";

Deno.test("Issue #6564: a child summary never widens what the parent closes", async () => {
  const met = await childMerged();
  await reconcile(met);
  assertEquals(hasGithubClosingReference(met.body, ISSUE, REPO), true);

  const missing = await childMerged(undefined, {
    summary: `${CHILD_SUMMARY}${MISSING_BLOCK}`,
  });
  await reconcile(missing);
  assertEquals(hasGithubClosingReference(missing.body, ISSUE, REPO), false);
  assertInOrder(missing.body, [
    HEADING,
    "## Not closing #42",
    "export the report",
  ]);

  const partOf = await childMerged(
    await parentBody({ summary: "## Summary\n\nPart of #42. Parent half.\n" }),
  );
  await reconcile(partOf);
  assertStringIncludes(partOf.body, HEADING);
  assertEquals(hasGithubClosingReference(partOf.body, ISSUE, REPO), false);
});

Deno.test("Issue #6564: a second child is added after the first", async () => {
  const world = await childMerged();
  await reconcile(world);
  world.headSha = LATER_HEAD;
  world.summary = CHILD_2_SUMMARY;
  world.pulls = [mergedChild(200)];
  await reconcile(world);

  assertInOrder(world.body, [
    "Parent delivered",
    HEADING,
    "Child fixed",
    "# Stacked PR #200",
    "Second child added logging.",
    FOOTER_START,
  ]);
  assertEquals(
    summaryDigestFromBody(world.body),
    await prSummaryDigest(CHILD_2_SUMMARY),
  );
});

Deno.test("Issue #6564: the bump note and worker markers survive the append and a rebuild", async () => {
  const note = `${APPLIED_BUMP_NOTE_PREFIX} (deadbee; \`deno.lock\`)`;
  const world = await childMerged(
    await parentBody({
      extraSections: `\n## Milestone\nv2 release\n\n${note}\n`,
      tier: "haiku",
      assignmentId: "12345678-1234-4234-8234-123456789abc",
    }),
  );
  const assignment = assignmentIdFromBody(world.body);
  assert(assignment);

  const assertKept = () => {
    assertStringIncludes(world.body, `\n${note}\n${FOOTER_START}`);
    assertStringIncludes(world.body, "\n## Milestone\nv2 release\n");
    assertEquals(subAgentTierFromBody(world.body), "haiku");
    assertEquals(assignmentIdFromBody(world.body), assignment);
  };
  await reconcile(world);
  assertInOrder(world.body, [HEADING, "Child fixed", note, FOOTER_START]);
  assertKept();

  world.headSha = LATER_HEAD;
  world.summary = PARENT_V2;
  world.pulls = [];
  await reconcile(world);
  assertStringIncludes(world.body, "Parent rewrote its summary.");
  assertKept();
});

Deno.test("Issue #6564: a bundle companion follows the child's own closure block where it has one", async () => {
  const block = (entry: string) =>
    `\n## Acceptance Criteria for #50\n\n${entry}\n`;
  const summary = `${PARENT_SUMMARY}${
    block("- met: one. evidence: tests/a_test.ts")
  }`;
  const bundled = await parentBody({
    summary,
    extraSections: buildBundlePrSection(summary, [{ number: 50, body: "" }]),
  });
  assertStringIncludes(bundled, "- Closes #50");

  const missing = await childMerged(bundled, {
    summary: `${CHILD_SUMMARY}${
      block("- missing: two. reason: not delivered")
    }`,
  });
  await reconcile(missing);
  assertStringIncludes(missing.body, HEADING);
  assertStringIncludes(missing.body, "- Part of #50");
  assertEquals(missing.body.includes("- Closes #50"), false);
  assertEquals(parseBundleMarker(missing.body), [50]);

  const silent = await childMerged(bundled);
  await reconcile(silent);
  assertStringIncludes(silent.body, HEADING);
  assertStringIncludes(silent.body, "- Closes #50");
});

Deno.test("Issue #6564: a child summary too long to include is linked instead", async () => {
  const filler = (word: string, count: number) =>
    `${word} filler line\n`.repeat(count);
  const parent = `## Summary\n\nCloses #42.\n\n${filler("parent", 3000)}`;
  const world = await childMerged(await parentBody({ summary: parent }), {
    summary: `## Summary\n\n${filler("child", 1500)}`,
  });
  await reconcile(world);

  assertEquals(world.edits, 1);
  assertStringIncludes(world.body, parent.trimEnd());
  assertStringIncludes(
    world.body,
    `${HEADING}\n\nPR #199 was merged into this branch for the same issue. ` +
      `Its summary is too long to include here. It is in [\`${SUMMARY_PATH}\`](${SUMMARY_PATH}) on this branch.`,
  );
  assertEquals(world.body.includes("child filler line"), false);
  assertEquals(world.body.includes(PR_BODY_LENGTH_DEGRADATION_NOTE), false);
  assert(world.body.length <= GITHUB_ISSUE_BODY_MAX_CHARS);
});

Deno.test("Issue #6564: the verifier's candidate keeps a child-owned body, and reads its own rewrite", async () => {
  const world = await childMerged();
  await reconcile(world);
  const live = world.body;

  const candidate = async (checkoutSummary: string) => {
    const repoPath = await checkoutWith(checkoutSummary);
    try {
      world.calls = [];
      const input = {
        repo: REPO,
        prNumber: PARENT_PR,
        repoPath,
        beforeSha: undefined,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      };
      const deps = {
        logger: loggerFor(world),
        runGitCommand: gitFor(world),
        runGhCommand: ghFor(world),
      };
      const view = {
        body: live,
        files: [],
        headRefName: BRANCH,
        headRefOid: world.headSha,
      };
      const result = await buildSyncedPrBodyCandidate(input, deps, view);
      assert(result.ok && result.value.kind === "candidate");
      return result.value.body;
    } finally {
      await Deno.remove(repoPath, { recursive: true });
    }
  };

  assertEquals(await candidate(CHILD_SUMMARY), live);

  const rebuilt = await candidate(PARENT_V2);
  assertStringIncludes(rebuilt, "Parent rewrote its summary.");
  assertEquals(rebuilt.includes(HEADING), false);
  assertEquals(
    world.calls.some((args) => args[1]?.includes("/commits")),
    false,
  );
});

Deno.test("Issue #6564: branch evidence is added when neither text references a screenshot", async () => {
  const world = await childMerged(undefined, {
    files: ["docs/evidence/rounding.png"],
  });
  await reconcile(world);

  assertInOrder(world.body, [
    HEADING,
    "Child fixed",
    "## Evidence",
    "![rounding](",
    FOOTER_START,
  ]);
});

Deno.test("Issue #6564: a body with no digest marker gains the child section and a digest", async () => {
  const legacy = (await parentBody()).replace(
    /\n<!-- vibe-pr-summary sha256="[0-9a-f]{64}" -->/,
    "",
  );
  assertEquals(summaryDigestFromBody(legacy), undefined);
  const world = await childMerged(legacy);
  const result = await directSync(world, CHILD_SUMMARY);

  assert(result.ok);
  assertInOrder(world.body, ["Parent delivered", HEADING, "Child fixed"]);
  assertEquals(
    summaryDigestFromBody(world.body),
    await prSummaryDigest(CHILD_SUMMARY),
  );
});

Deno.test("Issue #6564: a head that is not a full commit SHA is skipped without a lookup", async () => {
  const world = await childMerged(undefined, { headSha: "main" });
  const before = world.body;
  assert(
    summaryDigestFromBody(before) !== await prSummaryDigest(CHILD_SUMMARY),
  );
  const result = await directSync(world, CHILD_SUMMARY);

  assert(result.ok);
  assertEquals(result.value, {
    status: "skipped",
    reason: "summary author could not be read",
  });
  assertEquals(world.edits, 0);
  assertEquals(world.body, before);
  assert(world.warnings.some((w) => w.includes("not a full commit SHA")));
  assertEquals(world.calls.some((args) => args[0] === "api"), false);
});

Deno.test("Issue #6564: a child section already there only has its stale digest replaced", async () => {
  const world = await childMerged();
  await reconcile(world);
  const synced = world.body;
  const current = await prSummaryDigest(CHILD_SUMMARY);
  world.body = synced.replace(current, "0".repeat(64));
  assertEquals(summaryDigestFromBody(world.body), "0".repeat(64));
  world.edits = 0;
  await reconcile(world);

  assertEquals(world.edits, 1);
  assertEquals(
    world.body.split("\n").filter((line) => line === HEADING).length,
    1,
  );
  assertEquals(world.body, synced);
  assertEquals(summaryDigestFromBody(world.body), current);
});
