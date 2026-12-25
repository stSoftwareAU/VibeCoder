/**
 * The review gate and a red dependency audit (Issue #5875, parent #3116).
 *
 * A red rollup is the fleet's to fix, and a red dependency audit is no
 * exception: whether or not CI-fix has replied at the head, it is skipped as
 * `ci-failed` and nothing is posted. It is never `ready`, so it is never
 * approved.
 */
import { assertEquals } from "@std/assert";
import {
  pass,
  type RollupContextNode,
} from "../../../.claude/skills/review-fleet-prs/scripts/gate.ts";
import { buildCiFixAttemptMarker } from "../lib/ci_fix_attempt_markers.ts";

const REVIEWER = "stsoftware-pr-reviewer[bot]";
const FLEET_LOGIN = "VibeCoderST";
const FLEET = new Set([FLEET_LOGIN]);
const REPOS = new Set(["acme/app"]);
const HEAD = "a".repeat(40);
const OLD_HEAD = "b".repeat(40);
const AUDIT = "audit (Deno Audit)";

const auditRed: RollupContextNode[] = [
  { __typename: "CheckRun", name: AUDIT, conclusion: "FAILURE" },
  { __typename: "CheckRun", name: "lint", conclusion: "SUCCESS" },
];

const lintRed: RollupContextNode[] = [
  { __typename: "CheckRun", name: "lint", conclusion: "FAILURE" },
  { __typename: "CheckRun", name: AUDIT, conclusion: "SUCCESS" },
];

interface Review {
  author: { login: string };
  state: string;
  body: string;
  commit: { oid: string };
}

function fleetPr(contexts: RollupContextNode[], reviews: Review[] = []) {
  return {
    number: 41,
    title: "feat: add widget",
    url: "https://github.com/acme/app/pull/41",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    autoMergeRequest: null,
    headRefOid: HEAD,
    baseRefName: "main",
    repository: {
      nameWithOwner: "acme/app",
      defaultBranchRef: { name: "main" },
    },
    author: { login: FLEET_LOGIN },
    commits: {
      nodes: [{
        commit: {
          statusCheckRollup: {
            state: "FAILURE",
            contexts: { nodes: contexts },
          },
          checkSuites: { nodes: [] },
        },
      }],
    },
    reviews: { nodes: reviews },
  };
}

/** One CI-fix comment carrying an attempt marker. */
function ciFixComment(
  author: string,
  options: { check?: string; head?: string } = {},
) {
  const marker = buildCiFixAttemptMarker({
    signature: "abe7d51c7246e6b3",
    checkName: options.check ?? AUDIT,
    head: options.head ?? HEAD,
    attempt: 1,
    outcome: "no-change",
  });
  return {
    id: 9,
    user: { login: author },
    body: `No change required for audit.\n\n${marker}`,
    created_at: "2026-10-04T00:00:00Z",
  };
}

/** Runs one gate pass against a stubbed `gh`; records every call. */
async function runPass(
  pr: ReturnType<typeof fleetPr>,
  comments: unknown[],
) {
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "api" && args[1] === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          search: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [pr],
          },
        },
      }));
    }
    if (args[0] === "api" && args[1] === "repos/acme/app/issues/41/comments") {
      return Promise.resolve(JSON.stringify(comments));
    }
    if (args[0] === "api" && args[1] === "repos/acme/app/pulls/41/files") {
      return Promise.resolve("[]");
    }
    // Other PRs have no comments: gh prints an empty JSON list (Issue #4398).
    if (args[0] === "api" && args[1]?.endsWith("/comments")) {
      return Promise.resolve("[]");
    }
    return Promise.resolve("");
  };
  const dir = await Deno.makeTempDir();
  try {
    const result = await pass(REPOS, FLEET, REVIEWER, { gh, dir });
    return { result, calls };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** True when the gate posted anything itself (it never may). */
function postedAnything(calls: string[][]): boolean {
  return calls.some((c) =>
    (c[0] === "pr" && (c[1] === "review" || c[1] === "comment")) ||
    c.includes("POST")
  );
}

Deno.test("gate: a red audit is ci-failed with nothing posted, whether or not CI-fix replied at the head (Issue #5875)", async () => {
  const statusRed: RollupContextNode[] = [
    { __typename: "StatusContext", context: "cargo audit", state: "FAILURE" },
  ];
  const sentBackEarlier: Review[] = [{
    author: { login: REVIEWER },
    state: "CHANGES_REQUESTED",
    body: "audit still red",
    commit: { oid: OLD_HEAD },
  }];
  const cases: [string, ReturnType<typeof fleetPr>, unknown[]][] = [
    ["no reply", fleetPr(auditRed), []],
    ["replied", fleetPr(auditRed), [ciFixComment(FLEET_LOGIN)]],
    ["status context, replied", fleetPr(statusRed), [
      ciFixComment(FLEET_LOGIN, { check: "cargo audit" }),
    ]],
    ["new head after an old send-back", fleetPr(auditRed, sentBackEarlier), [
      ciFixComment(FLEET_LOGIN),
    ]],
    ["another check red", fleetPr(lintRed), [
      ciFixComment(FLEET_LOGIN, { check: "lint" }),
    ]],
  ];
  for (const [label, pr, comments] of cases) {
    const { result, calls } = await runPass(pr, comments);
    assertEquals(result.ready, [], label);
    assertEquals(result.skipped, { "ci-failed": 1 }, label);
    assertEquals(Object.hasOwn(result, "auditBlocked"), false, label);
    assertEquals(postedAnything(calls), false, label);
    // Nothing about the audit is looked up, so no comment read is spent.
    assertEquals(
      calls.some((c) => String(c[1]).endsWith("/comments")),
      false,
      label,
    );
  }
});
