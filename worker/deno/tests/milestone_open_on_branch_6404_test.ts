/**
 * Tests for Issue #6404: a milestone rollup names an open issue whose PR has
 * merged into the milestone branch (usually as `Part of #N`, with a criterion
 * left unmet). It is listed under "On the branch, issue still open" with a
 * `Part of #N` line, never under "Issues addressed" and never with a closing
 * keyword, and an open rollup is rewritten when such a PR lands.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "@std/assert";
import {
  buildMilestoneSummaryBody,
  checkAndHandleMilestoneCompletions,
  type MilestoneCompletionDeps,
} from "../lib/milestone_completion.ts";
import { findMergedPartials } from "../lib/merged_partial_prs.ts";
import { redactGhBodyText } from "../lib/gh_body_redaction.ts";

const REPO = "owner/repo";
const MILESTONE = { title: "secret-assignment rule hardening", number: 7 };
const BRANCH = "milestone/secret-assignment-rule-hardening";
const OTHER_BRANCH = "milestone/secret-redaction-follow-ups";

/** The merged PR that closed #5327 on the milestone branch. */
const PR_5401 = {
  number: 5401,
  title: "Redact tokens (#5327)",
  baseRefName: BRANCH,
  headRefName: "issue-5327-x",
  mergedAt: "2026-12-30T10:00:00Z",
  author: { login: "bot" },
  isCrossRepository: false,
};

/** The child PR for open #6000, merged into the branch as `Part of #6000`. */
const PR_6001 = {
  number: 6001,
  title: "Redact assignments in one repository (#6000)",
  baseRefName: BRANCH,
  headRefName: "issue-6000-x",
  mergedAt: "2026-12-31T01:12:00Z",
  author: { login: "bot" },
  isCrossRepository: false,
};

/** Live REST view of an issue. */
interface RestIssue {
  title: string;
  state: "open" | "closed";
  updated_at: string;
  milestone: { number: number; title: string } | null;
}

/** What the fake GitHub holds, mutable between scans. */
interface World {
  /** Merged PRs based on the milestone branch. */
  mergedIntoBranch: (typeof PR_6001)[];
  /** Live REST issues by number. */
  rest: Record<number, RestIssue>;
  /** Timeline events by issue number; a missing entry answers `[]`. */
  timeline: Record<number, unknown[] | "unreadable">;
  /** The open summary PR, rewritten by `pr edit`. */
  live: {
    number: number;
    title: string;
    state: string;
    headRefName: string;
    isCrossRepository: boolean;
    body: string;
  };
  edits: number;
  created: string[];
}

function newWorld(): World {
  return {
    mergedIntoBranch: [PR_5401],
    rest: {
      5327: {
        title: "Redact tokens",
        state: "closed",
        updated_at: "2026-12-30T10:00:00Z",
        milestone: MILESTONE,
      },
      6000: {
        title: "Redact secret assignments",
        state: "open",
        updated_at: "2026-12-31T01:12:00Z",
        milestone: MILESTONE,
      },
    },
    timeline: {},
    live: {
      number: 301,
      title: `Milestone: ${MILESTONE.title}`,
      state: "OPEN",
      headRefName: BRANCH,
      isCrossRepository: false,
      body: "old rollup body",
    },
    edits: 0,
    created: [],
  };
}

/**
 * A fake GitHub for one milestone that still has an open child (#6000), with
 * an open rollup PR #301 headed by the milestone branch. Its closed issue is
 * #5327. Merged PRs are found by `(#N)` title search and by the `--base` list.
 */
function worldGhFn(world: World) {
  return async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (args[0] === "api") {
      const path = args[1] ?? "";
      if (path.includes("/milestones?")) return JSON.stringify([MILESTONE]);
      if (path === "repos/owner/repo/milestones/7") {
        return JSON.stringify({ open_issues: 1 });
      }
      if (key.includes(".default_branch")) return "main";
      if (path.includes("issues?milestone=7&state=open")) {
        return JSON.stringify([{
          number: 6000,
          title: world.rest[6000]!.title,
          body: "",
          user: { login: "owner" },
        }]);
      }
      if (
        path.includes("issues?milestone=7") && path.includes("state=closed")
      ) {
        return JSON.stringify(
          Object.entries(world.rest)
            .filter(([, i]) =>
              i.state === "closed" && i.milestone?.number === 7
            )
            .map(([n, i]) => ({
              number: Number(n),
              title: i.title,
              updated_at: i.updated_at,
            })),
        );
      }
      const timeline = path.match(
        /^repos\/owner\/repo\/issues\/(\d+)\/timeline/,
      );
      if (timeline) {
        const events = world.timeline[Number(timeline[1])] ?? [];
        if (events === "unreadable") throw new Error("HTTP 502: Bad Gateway");
        return JSON.stringify(events);
      }
      const issue = path.match(/^repos\/owner\/repo\/issues\/(\d+)$/);
      if (issue) {
        const row = world.rest[Number(issue[1])];
        if (row === undefined) throw new Error(`HTTP 404: #${issue[1]}`);
        return JSON.stringify({ number: Number(issue[1]), ...row });
      }
      if (path.includes("/branches/milestone")) {
        return JSON.stringify({ name: path.split("/branches/")[1] ?? "" });
      }
      return "[]";
    }
    if (args[0] === "pr" && args[1] === "list") {
      if (
        args.includes("--head") && args[args.indexOf("--head") + 1] === BRANCH
      ) {
        return JSON.stringify([world.live]);
      }
      if (args.includes("--base")) {
        return args[args.indexOf("--base") + 1] === BRANCH
          ? JSON.stringify(world.mergedIntoBranch)
          : "[]";
      }
      const search = args[args.indexOf("--search") + 1] ?? "";
      const m = search.match(/\(#(\d+)\)/);
      if (m && search.includes("in:title")) {
        return JSON.stringify(
          world.mergedIntoBranch.filter((pr) =>
            pr.title.endsWith(`(#${m[1]})`)
          ),
        );
      }
      return "[]";
    }
    if (args[0] === "pr" && args[1] === "view" && args[2] === "301") {
      return JSON.stringify(world.live);
    }
    if (args[0] === "pr" && args[1] === "edit" && args[2] === "301") {
      world.edits++;
      world.live.body = redactGhBodyText(args[args.indexOf("--body") + 1]!);
      return "";
    }
    if (args[0] === "pr" && args[1] === "create") {
      world.created.push(args[args.indexOf("--body") + 1] ?? "");
      return "https://github.com/owner/repo/pull/302";
    }
    return "[]";
  };
}

function deps(world: World): MilestoneCompletionDeps {
  return {
    refusedLabels: [
      "needs-revision",
      "refine-issue",
      "planning",
      "question",
      "needs-human",
    ],
    repos: [REPO],
    ghCommandFn: worldGhFn(world),
    log: (_msg: string) => {},
    authorOptions: { fleetAuthors: ["bot"] },
  };
}

/** The lines of one `### <heading>` section of a rollup body. */
function section(body: string, heading: string): string {
  const start = body.indexOf(`### ${heading}\n`);
  if (start < 0) return "";
  const rest = body.slice(start + heading.length + 5);
  const end = rest.indexOf("\n###");
  return end < 0 ? rest : rest.slice(0, end);
}

// ============================================================================
// checkAndHandleMilestoneCompletions (Issue #6404): the issue's own scenario
// ============================================================================

Deno.test("checkAndHandleMilestoneCompletions - an open rollup is rewritten to name an open issue once its PR lands on the branch, with no change to the closed issues (Issue #6404)", async () => {
  const world = newWorld();
  const d = deps(world);

  // Before the child PR lands, the open issue has no PR on the branch and is
  // not listed anywhere.
  await checkAndHandleMilestoneCompletions(d);
  assertEquals(world.edits, 1);
  assertStringIncludes(world.live.body, "Part of #5327");
  assertFalse(world.live.body.includes("#6000"));
  assertFalse(world.live.body.includes("On the branch, issue still open"));

  // A rescan with nothing changed keeps the body.
  await checkAndHandleMilestoneCompletions(d);
  assertEquals(world.edits, 1);

  // The child PR merges as `Part of #6000` and the issue stays open.
  world.mergedIntoBranch = [PR_5401, PR_6001];
  await checkAndHandleMilestoneCompletions(d);
  assertEquals(world.edits, 2, "the landed child PR rewrites the open rollup");

  const body = world.live.body;
  assertStringIncludes(body, "Part of #6000");
  assertStringIncludes(body, "Part of #5327");
  assertStringIncludes(
    section(body, "On the branch, issue still open"),
    "- #6000: Redact secret assignments",
  );
  assertFalse(section(body, "Issues addressed").includes("#6000"));
  assertStringIncludes(
    section(body, "Issues addressed"),
    "- #5327: Redact tokens",
  );
  assertFalse(
    /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#6000\b/i.test(body),
    "an open issue never gets a closing keyword",
  );
  assertEquals(world.created, [], "no second rollup is raised");
});

Deno.test("checkAndHandleMilestoneCompletions - an open issue reopened after its PR merged is not listed as delivered (Issue #6404)", async () => {
  const world = newWorld();
  world.mergedIntoBranch = [PR_5401, PR_6001];
  world.timeline[6000] = [{
    event: "reopened",
    actor: { login: "owner" },
    created_at: "2026-12-31T02:00:00Z",
  }];

  await checkAndHandleMilestoneCompletions(deps(world));

  assertStringIncludes(world.live.body, "Part of #5327");
  assertFalse(world.live.body.includes("#6000"));
});

Deno.test("checkAndHandleMilestoneCompletions - an open issue whose PR merged here but which now sits in another milestone is not listed (Issue #6404)", async () => {
  const world = newWorld();
  world.mergedIntoBranch = [PR_5401, PR_6001];
  world.rest[6000] = {
    ...world.rest[6000]!,
    milestone: { number: 99, title: "secret redaction follow-ups" },
  };

  await checkAndHandleMilestoneCompletions(deps(world));

  assertStringIncludes(world.live.body, "Part of #5327");
  assertFalse(world.live.body.includes("#6000"));
});

Deno.test("checkAndHandleMilestoneCompletions - an open issue with an unreadable timeline is flagged, never claimed (Issue #6404)", async () => {
  const world = newWorld();
  world.mergedIntoBranch = [PR_5401, PR_6001];
  world.timeline[6000] = "unreadable";

  await checkAndHandleMilestoneCompletions(deps(world));

  const body = world.live.body;
  assertStringIncludes(
    section(body, "Flagged — not claimed"),
    "- #6000: Redact secret assignments (issue timeline could not be read",
  );
  assertFalse(body.includes("Part of #6000"));
  assertFalse(body.includes("On the branch, issue still open"));
});

// ============================================================================
// buildMilestoneSummaryBody (Issue #6404)
// ============================================================================

Deno.test("buildMilestoneSummaryBody - lists an open issue on the branch in its own section, after the addressed ones (Issue #6404)", () => {
  const body = buildMilestoneSummaryBody(
    "Rollup",
    "main",
    [
      { number: 11, title: "Closed work" },
      { number: 12, title: "Open work", stillOpen: true },
    ],
    300,
  );

  assertStringIncludes(body, "Closes #300\nPart of #11\nPart of #12");
  assertStringIncludes(
    body,
    "### Issues addressed\n- #11: Closed work\n\n### On the branch, issue still open\n- #12: Open work\n",
  );
});

Deno.test("buildMilestoneSummaryBody - with no open issue on the branch the body has no new section (Issue #6404)", () => {
  const body = buildMilestoneSummaryBody("Rollup", "main", [
    { number: 11, title: "Closed work" },
  ], 300);
  assertFalse(body.includes("On the branch, issue still open"));
  assertStringIncludes(body, "### Issues addressed\n- #11: Closed work\n\n###");
});

// ============================================================================
// findMergedPartials (Issue #6404)
// ============================================================================

Deno.test("findMergedPartials - a merged milestone or partial rollup naming the open issue is not another partial delivery (Issue #6404)", async () => {
  const body = (n: number) =>
    `Part of #${n}\n\n## Acceptance Criteria\n\n- missing: Other repo (reason: out of scope)`;
  const rows = [
    {
      number: 6001,
      body: body(6000),
      mergedAt: "2026-12-31T01:12:00Z",
      author: { login: "bot" },
      headRefName: "issue-6000-x",
    },
    {
      number: 6100,
      body: `Closes #300\nPart of #6000`,
      mergedAt: "2026-12-31T05:00:00Z",
      author: { login: "bot" },
      headRefName: BRANCH,
    },
    {
      number: 6101,
      body: `Part of #6000`,
      mergedAt: "2026-12-31T04:00:00Z",
      author: { login: "bot" },
      headRefName: "partial-rollup/secret-assignment-rule-hardening-abc",
    },
    {
      number: 6102,
      body: body(6000),
      mergedAt: "2026-12-31T06:00:00Z",
      author: { login: "bot" },
      headRefName: OTHER_BRANCH.replace("milestone/", "issue-6000-"),
    },
  ];
  const found = await findMergedPartials({
    repo: REPO,
    issueNumber: 6000,
    ghCommandFn: (args) => {
      assert(args.join(" ").includes("headRefName"));
      return Promise.resolve(JSON.stringify(rows));
    },
    fleetAuthors: ["bot"],
  });
  assert(found.ok);
  assertEquals(found.partials.prNumbers, [6001, 6102]);
});
