/**
 * The test-change policy (Issue #4655): config, the governing issues a PR
 * is held to, and the per-note evidence checks, through the real functions
 * and a fake `gh`.
 *
 * The fake's reply shapes were copied from observed `gh` output:
 * - `gh pr view 4639 -R stSoftwareAU/VibeCoder --json closingIssuesReferences,headRefName,body`
 *   gives `closingIssuesReferences` (an array, empty on that PR), `headRefName`
 *   and `body`; a merged PR (#4742, closing #4613) gives each reference as
 *   `{id, number, repository: {id, name, owner: {id, login}}, url}`.
 * - `gh api repos/stSoftwareAU/VibeCoder/issues/4655 --jq '{title, state,
 *   user: .user.login, author_association}'` gives `author_association`
 *   `MEMBER` and a login under `user`; the raw API nests it as `user.login`,
 *   which is the shape the fake returns.
 * - A contents response is `{type, encoding: "base64", content, ...}`; a
 *   directory is an array.
 */

import { parseTestChangeNotes } from "../lib/pre_pr_verifier.ts";
import {
  MAX_GOVERNING_ISSUES,
  MILESTONE_PROVENANCE_MAX_CHILDREN,
} from "../lib/governing_issue_limits.ts";
import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertThrows,
} from "@std/assert";
import {
  HOLD_POLICY_VERSION,
  type TestChangeNote,
} from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";
import type { RunGh } from "../../../.claude/skills/review-fleet-prs/scripts/needs_human.ts";
import {
  type AssessedPr,
  assessTestChanges,
  describeTestPolicy,
  type EffectiveTestPolicy,
  effectiveTestPolicy,
  issueApprovedNow,
  loadTestPolicy,
  normaliseWs,
  quoteFound,
  resolveGoverningIssues,
  type TestChangeAssessment,
  testModeFor,
} from "../../../.claude/skills/review-fleet-prs/scripts/test_change_policy.ts";
import {
  decidePostOutcome,
  postTestPolicy,
} from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";

const SHA = "a".repeat(40);
// The compare answer's merge base (Issue #5692); contents read there are base contents.
const MERGE_BASE = "b".repeat(40);
const REQUIRED = "Retries must run three times before the job is marked failed";
const ISSUE_BODY =
  `Acceptance:\n- ${REQUIRED}.\n- The old two-retry default is gone.`;

const ISSUE_3416 = {
  title: "Retry policy",
  body: ISSUE_BODY,
  state: "open",
  user: { login: "nleck" },
  author_association: "MEMBER",
};

const DEFAULT_ISSUES: Record<string, Record<string, unknown> | Error> = {
  "acme/widgets#3416": ISSUE_3416,
};

// A file's text; a directory; or a gh error for that path.
type Entry = string | "dir" | Error;

// At the head.
const DEFAULT_CONTENTS: Record<string, Entry> = {
  "tests/retry_test.ts": "test('retries three times', () => {});\n",
  "tests/convert_fixed_test.ts": "test('converts at fixed rate', () => {});\n",
  "src/export.ts": "export function exportJson() {}\n",
};

// At the base branch: the removed CSV export and its symbol existed here.
const DEFAULT_BASE: Record<string, Entry> = {
  ...DEFAULT_CONTENTS,
  "tests/legacy_export_test.ts": "test('csv export', () => {});\n",
  "src/legacy_export.ts": "export function legacyExport() {}\n",
  "src/export.ts":
    "export function exportJson() {}\nexport function exportCsv() {}\n",
};

const PR_VIEW = {
  closingIssuesReferences: [{
    id: "I_kwDOexample",
    number: 3416,
    repository: {
      id: "R_kgDOexample",
      name: "widgets",
      owner: { id: "MDEyOk9yZ2FuaXphdGlvbjE=", login: "acme" },
    },
    url: "https://github.com/acme/widgets/issues/3416",
  }],
  headRefName: "feature/retries",
  body: "Closes #3416",
};

// A collaborators entry as `gh api repos/O/R/collaborators` returns it.
type Collaborator = {
  login: string;
  permissions: Record<string, boolean>;
};
const writer = (login: string): Collaborator => ({
  login,
  permissions: {
    admin: false,
    maintain: false,
    push: true,
    triage: true,
    pull: true,
  },
});
const reader = (login: string, triage = false): Collaborator => ({
  login,
  permissions: {
    admin: false,
    maintain: false,
    push: false,
    triage,
    pull: true,
  },
});
// The fleet's own account: it holds write access on the repos it works.
const FLEET_LOGIN = "VibeCoderST";
// Who holds write access on each repo; a repo not listed answers 404.
const DEFAULT_WRITERS: Record<string, Collaborator[]> = {
  "acme/widgets": [writer("nleck"), writer(FLEET_LOGIN)],
};

interface Fx {
  // Collaborators per repo (Issue #6516), keyed "owner/repo"; an Error fails
  // the read. Merged over DEFAULT_WRITERS.
  collaborators?: Record<string, Collaborator[] | Error>;
  // Members per `exclusion_team`, keyed "org/slug"; an Error fails the read.
  teams?: Record<string, string[] | Error>;
  // Files the compare answer lists (Issue #5692); default none.
  compareFiles?: { filename: string; status: string }[];
  pr?: Record<string, unknown>;
  prError?: Error;
  issues?: Record<string, Record<string, unknown> | Error>;
  // Head contents, read at the head sha.
  contents?: Record<string, Entry>;
  // Base contents, read at the base branch name (`baseRef`).
  base?: Record<string, Entry>;
  // Timeline events per issue, keyed "owner/repo#N"; page 1 only (later pages
  // are empty). An Error fails the read.
  timeline?: Record<string, unknown[] | Error>;
  // Title and body edit history per issue (the GraphQL edit-actor lookup),
  // keyed "owner/repo#N". An Error fails the read.
  editors?: Record<string, Editor[] | Error>;
  // Title renames per issue (the RenamedTitleEvent window of the same lookup),
  // keyed "owner/repo#N", oldest first. The newest 100 are served.
  renames?: Record<string, Rename[]>;
  // The renames connection's totalCount per issue; default: renames.length.
  renameTotals?: Record<string, number>;
}

// One body edit; `diff` is only served when the query asks for it.
type Editor = { editedAt: string; editor: string; diff?: string };

// One title rename: when it happened and who renamed the issue.
type Rename = { createdAt: string; actor: string };

function answer(args: string[], fx: Fx): string {
  if (args[0] === "pr") {
    if (fx.prError) throw fx.prError;
    return JSON.stringify(fx.pr ?? PR_VIEW);
  }
  if (args[0] === "api" && args[1] === "graphql") {
    // The edit-actor query passes owner, name and number as `-F key=value`.
    const arg = (name: string) =>
      args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
    const key = `${arg("owner")}/${arg("name")}#${arg("number")}`;
    const v: Editor[] | Error = fx.editors?.[key] ?? [];
    if (v instanceof Error) throw v;
    const renames = fx.renames?.[key] ?? [];
    const wantsDiff = args.some((a) => a.includes("editedAt diff editor"));
    return JSON.stringify({
      data: {
        repository: {
          issue: {
            userContentEdits: {
              totalCount: v.length,
              nodes: [...v].sort((a, b) => b.editedAt.localeCompare(a.editedAt))
                .slice(
                  args.some((a) => a.includes("userContentEdits(first:100)"))
                    ? 0
                    : -100,
                  args.some((a) => a.includes("userContentEdits(first:100)"))
                    ? 100
                    : undefined,
                )
                .map((e) => ({
                  editedAt: e.editedAt,
                  ...(wantsDiff && e.diff !== undefined
                    ? { diff: e.diff }
                    : {}),
                  editor: { login: e.editor },
                })),
            },
            timelineItems: {
              totalCount: fx.renameTotals?.[key] ?? renames.length,
              nodes: renames.slice(-100).map((r) => ({
                createdAt: r.createdAt,
                actor: { login: r.actor },
              })),
            },
          },
        },
      },
    });
  }
  if (args[0] === "api" && args[1] === "--paginate") {
    const collab =
      /^repos\/([^/]+\/[^/]+)\/collaborators\?affiliation=all&per_page=100$/
        .exec(args[2] ?? "");
    if (collab) {
      const v = { ...DEFAULT_WRITERS, ...fx.collaborators }[collab[1]!];
      if (v === undefined) throw new Error("gh: Not Found (HTTP 404)");
      if (v instanceof Error) throw v;
      return JSON.stringify(v);
    }
    const team = /^orgs\/([^/]+)\/teams\/([^/]+)\/members\?per_page=100$/
      .exec(args[2] ?? "");
    if (team) {
      const v = fx.teams?.[`${team[1]}/${team[2]}`];
      if (v === undefined) throw new Error("gh: Not Found (HTTP 404)");
      if (v instanceof Error) throw v;
      return JSON.stringify(v.map((login) => ({ login })));
    }
  }
  const endpoint = args[1] ?? "";
  const issue = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(endpoint);
  if (issue) {
    const issues = { ...DEFAULT_ISSUES, ...fx.issues };
    const v = issues[`${issue[1]}#${issue[2]}`];
    if (v === undefined) throw new Error("gh: Not Found (HTTP 404)");
    if (v instanceof Error) throw v;
    return JSON.stringify(v);
  }
  const timeline =
    /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/timeline\?per_page=\d+&page=(\d+)$/
      .exec(endpoint);
  if (timeline) {
    if (timeline[3] !== "1") return "[]";
    const v: unknown[] | Error =
      fx.timeline?.[`${timeline[1]}#${timeline[2]}`] ??
        [];
    if (v instanceof Error) throw v;
    return JSON.stringify(v);
  }
  if (/^repos\/[^/]+\/[^/]+\/compare\//.test(endpoint)) {
    return JSON.stringify({
      merge_base: MERGE_BASE,
      files: fx.compareFiles ?? [],
    });
  }
  const file = /^repos\/([^/]+\/[^/]+)\/contents\/(.+)\?ref=(.+)$/.exec(
    endpoint,
  );
  if (file) {
    const path = file[2]!.split("/").map((s) => decodeURIComponent(s)).join(
      "/",
    );
    const ref = decodeURIComponent(file[3]!);
    // A sha reads the head; anything else is a base branch name.
    const contents = /^[0-9a-f]{40}$/.test(ref) && ref !== MERGE_BASE
      ? { ...DEFAULT_CONTENTS, ...fx.contents }
      : { ...DEFAULT_BASE, ...fx.base };
    const v = contents[path];
    if (v === undefined) throw new Error("gh: Not Found (HTTP 404)");
    if (v instanceof Error) throw v;
    if (v === "dir") {
      return JSON.stringify([{ type: "file", name: "x", path }]);
    }
    return JSON.stringify({
      type: "file",
      encoding: "base64",
      content: `${btoa(v)}\n`,
      path,
    });
  }
  throw new Error(`unexpected gh call: ${args.join(" ")}`);
}

function fakeGh(fx: Fx = {}) {
  const calls: string[][] = [];
  const runGh: RunGh = (args) => {
    calls.push(args);
    try {
      return Promise.resolve(answer(args, fx));
    } catch (e) {
      return Promise.reject(e);
    }
  };
  return { calls, runGh };
}

const contentsCalls = (calls: string[][]) =>
  calls.filter((c) => c[0] === "api" && (c[1] ?? "").includes("/contents/"));

const POLICY: EffectiveTestPolicy = effectiveTestPolicy({});

const PR: AssessedPr = {
  repo: "acme/widgets",
  number: 42,
  headSha: SHA,
  kind: "fleet",
  testChanges: { removed: [], edited: [] },
  baseRef: "main",
};

const note = (over: Partial<TestChangeNote> = {}): TestChangeNote => ({
  file: "tests/retry_test.ts",
  line: 7,
  change: "expects 3 retries instead of 2",
  kind: "expected-value",
  verdict: "justified",
  obsolete: "The old default of two retries.",
  remaining: "Asserts the new default of three retries.",
  coverage: [{
    role: "existing",
    path: "tests/retry_test.ts",
    name: "retries three times",
  }],
  requirementQuote: REQUIRED,
  failsWithoutChange: "fails on the base branch with two retries",
  verification: "reverted the default to 2; the test failed",
  ...over,
});

async function assess(
  notes: TestChangeNote[],
  opts: {
    fx?: Fx;
    pr?: Partial<AssessedPr>;
    testChanges?: "none" | "trivial" | "tightened" | "meaningful";
    policy?: EffectiveTestPolicy;
  } = {},
): Promise<{ result: TestChangeAssessment; calls: string[][] }> {
  const g = fakeGh(opts.fx);
  const result = await assessTestChanges(
    { ...PR, ...opts.pr },
    { testChanges: opts.testChanges ?? "meaningful", testChangeNotes: notes },
    opts.policy ?? POLICY,
    g.runGh,
  );
  return { result, calls: g.calls };
}

// The finding that names the probed rule is present.
function assertFinding(r: TestChangeAssessment, fragment: string) {
  assert(
    r.findings.some((f) => f.problem.includes(fragment)),
    `no finding containing "${fragment}": ${JSON.stringify(r.findings)}`,
  );
}

// The same note with only the probed field made legal passes every check.
function assertApproved(r: TestChangeAssessment) {
  assertEquals(r.findings, []);
  assertEquals(r.retry, undefined);
  assertEquals(r.approved.length, 1, JSON.stringify(r));
}

// ----- configuration -------------------------------------------------------

Deno.test("policy defaults: evidence review for every repo, nothing held or trusted", () => {
  assertEquals(effectiveTestPolicy({}), {
    version: HOLD_POLICY_VERSION,
    mode: "evidence",
    holdAllRepos: [],
    legacyAutoRelease: [],
    fleetWorkerLogins: [],
    exclusionTeam: "",
  });
  assertEquals(
    effectiveTestPolicy({ pr_reviewer_test_hold_repos: null }).holdAllRepos,
    [],
  );
});

Deno.test("policy: pr_reviewer_test_hold_repos is the owner override list", () => {
  const p = effectiveTestPolicy({
    pr_reviewer_test_hold_repos: ["acme/widgets"],
  });
  assertEquals(p.holdAllRepos, ["acme/widgets"]);
  assertEquals(p.mode, "evidence");
});

Deno.test("policy: a malformed hold list throws with the exact message", () => {
  const message =
    'pr_reviewer_test_hold_repos must be an array of "owner/repo" strings';
  for (const bad of ["acme/widgets", [1], ["noslash"], [""], { 0: "a/b" }]) {
    const e = assertThrows(
      () => effectiveTestPolicy({ pr_reviewer_test_hold_repos: bad }),
      Error,
    );
    assertEquals(e.message, message);
  }
});

Deno.test("policy: a legacy auto-release list is ignored and reported", () => {
  const p = effectiveTestPolicy({ pr_reviewer_auto_release: ["c/d"] });
  assertEquals(p.legacyAutoRelease, ["c/d"]);
  assertEquals(p.holdAllRepos, []);
  assertEquals(p.mode, "evidence");
  assertEquals(testModeFor(p, "c/d"), "evidence");
  // Malformed is reported as empty, never thrown: it is ignored anyway.
  assertEquals(
    effectiveTestPolicy({ pr_reviewer_auto_release: ["x"] }).legacyAutoRelease,
    [],
  );
});

Deno.test("policy: allowed_authors, authorized_commenters and pr_reviewers are not read as trust (Issue #6516)", () => {
  assertEquals(
    effectiveTestPolicy({
      allowed_authors: ["alice"],
      authorized_commenters: ["github-actions[bot]"],
      pr_reviewers: ["dave"],
    }),
    effectiveTestPolicy({}),
  );
});

Deno.test("policy: exclusion_team is carried as org/slug; a malformed one throws (Issue #6516)", () => {
  assertEquals(
    effectiveTestPolicy({ exclusion_team: " acme/vibe-workers " })
      .exclusionTeam,
    "acme/vibe-workers",
  );
  assertEquals(effectiveTestPolicy({ exclusion_team: "" }).exclusionTeam, "");
  assertEquals(effectiveTestPolicy({ exclusion_team: null }).exclusionTeam, "");
  for (const bad of ["vibe-workers", 3, ["acme/x"], "a/b/c"]) {
    const e = assertThrows(
      () => effectiveTestPolicy({ exclusion_team: bad }),
      Error,
    );
    assertEquals(e.message, 'exclusion_team must be an "org/slug" string');
  }
});

Deno.test("policy: fleet worker logins are this host, fleet_pr_authors and service_accounts", () => {
  const p = effectiveTestPolicy({
    github_user: "A",
    fleet_pr_authors: ["b"],
    service_accounts: ["VibeCoderST"],
  });
  assert(p.fleetWorkerLogins.includes("A"));
  assert(p.fleetWorkerLogins.includes("b"));
  assert(p.fleetWorkerLogins.includes("VibeCoderST"));
});

Deno.test("loadTestPolicy: a missing file is an error, never the defaults; other read errors rethrow (Issue #5174)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await assertRejects(
      () => loadTestPolicy(`${dir}/missing.json`),
      Error,
      "not found",
    );
    await assertRejects(() => loadTestPolicy(dir));
    const f = `${dir}/config.json`;
    await Deno.writeTextFile(
      f,
      JSON.stringify({
        pr_reviewer_test_hold_repos: ["acme/widgets"],
        exclusion_team: "acme/vibe-workers",
      }),
    );
    const p = await loadTestPolicy(f);
    assertEquals(p.holdAllRepos, ["acme/widgets"]);
    assertEquals(p.exclusionTeam, "acme/vibe-workers");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("testModeFor: hold-all only for a listed repo, case-insensitively", () => {
  const p = effectiveTestPolicy({
    pr_reviewer_test_hold_repos: ["Acme/Widgets"],
  });
  assertEquals(testModeFor(p, "acme/widgets"), "hold-all");
  assertEquals(testModeFor(p, "ACME/WIDGETS"), "hold-all");
  assertEquals(testModeFor(p, "acme/other"), "evidence");
});

Deno.test("describeTestPolicy: one line, none when empty", () => {
  assertEquals(
    describeTestPolicy(effectiveTestPolicy({})),
    `test-change policy v${HOLD_POLICY_VERSION}: evidence review; owner-hold repos: none; ignored legacy pr_reviewer_auto_release: none`,
  );
  assertEquals(
    describeTestPolicy(effectiveTestPolicy({
      pr_reviewer_test_hold_repos: ["a/b"],
      pr_reviewer_auto_release: ["c/d"],
    })),
    `test-change policy v${HOLD_POLICY_VERSION}: evidence review; owner-hold repos: a/b; ignored legacy pr_reviewer_auto_release: c/d`,
  );
});

Deno.test("quoteFound: plain substring after whitespace normalisation, no word minimum", () => {
  const issues = [{ title: "T", body: "Must return\n  exactly three" }];
  assert(quoteFound("exactly  three", issues));
  assert(quoteFound("T", issues));
  assertFalse(quoteFound("", issues));
  assertFalse(quoteFound("   ", issues));
  assertFalse(quoteFound("exactly four", issues));
  // A line in the worker's record block is bookkeeping, not a requirement.
  const recorded = [{
    title: "T",
    body:
      "Body\n\n<!-- vibe-worker-record-start -->\nDepends on #9\n<!-- vibe-worker-record-end -->",
  }];
  assert(quoteFound("Body", recorded));
  assertFalse(quoteFound("Depends on #9", recorded));
  assertEquals(normaliseWs("  a \n b  "), "a b");
});

// ----- governing issues ----------------------------------------------------

const FLEET = { repo: "acme/widgets", number: 42, kind: "fleet" as const };
const DEPENDABOT = { ...FLEET, kind: "dependabot" as const };
const TRUST = {
  fleetWorkerLogins: [] as string[],
  exclusionTeam: "",
};

Deno.test("governing issues: a cross-repo OWNER is trusted only as a writer of that repo (Issue #6516)", async () => {
  const fx = {
    pr: {
      ...PR_VIEW,
      closingIssuesReferences: [{
        number: 3416,
        repository: {
          name: "other",
          owner: { login: "stranger" },
        },
      }],
    },
    issues: {
      "stranger/other#3416": {
        ...ISSUE_3416,
        user: { login: "stranger" },
        author_association: "OWNER",
      },
    },
  };
  // OWNER association alone, with only read access, is not trust.
  const denied = await resolveGoverningIssues(
    FLEET,
    TRUST,
    fakeGh({
      ...fx,
      collaborators: {
        "stranger/other": [writer("alice"), reader("Stranger")],
      },
    }).runGh,
  );
  assertEquals(denied.issues, []);
  assert(denied.problems.some((p) => p.includes("not by a trusted author")));
  assertEquals(denied.awaitingApproval, []);
  // A repo whose collaborators cannot be listed (404) can vouch for nobody.
  const unlisted = await resolveGoverningIssues(
    FLEET,
    TRUST,
    fakeGh(fx).runGh,
  );
  assertEquals(unlisted.issues, []);
  assert(
    unlisted.problems.some((p) =>
      p.includes(
        "not by a trusted author: its repository's collaborators cannot be listed",
      )
    ),
    JSON.stringify(unlisted.problems),
  );
  assertFalse(unlisted.problems.some((p) => p.startsWith("fetch failed:")));
  // Write access on acme/widgets gives no trust on stranger/other (#2734).
  const elsewhere = await resolveGoverningIssues(
    FLEET,
    TRUST,
    fakeGh({
      ...fx,
      collaborators: {
        "acme/widgets": [writer("Stranger")],
        "stranger/other": [writer("alice")],
      },
    }).runGh,
  );
  assertEquals(elsewhere.issues, []);
  const allowed = await resolveGoverningIssues(
    FLEET,
    TRUST,
    fakeGh({ ...fx, collaborators: { "stranger/other": [writer("stranger")] } })
      .runGh,
  );
  assertEquals(allowed.issues.map((i) => i.repo), ["stranger/other"]);
  assertEquals(allowed.problems, []);
});

Deno.test("governing issues: closing reference, read with title and body only", async () => {
  const g = fakeGh();
  const r = await resolveGoverningIssues(FLEET, TRUST, g.runGh);
  assertEquals(r.problems, []);
  assertEquals(r.issues, [{
    repo: "acme/widgets",
    number: 3416,
    title: "Retry policy",
    body: ISSUE_BODY,
    source: "closing",
  }]);
  assertEquals(g.calls[0], [
    "pr",
    "view",
    "42",
    "-R",
    "acme/widgets",
    "--json",
    "closingIssuesReferences,headRefName,body",
  ]);
  assertEquals(g.calls[1], ["api", "repos/acme/widgets/issues/3416"]);
  assertFalse(g.calls.some((c) => c.join(" ").includes("comments")));
});

Deno.test("governing issues: the worker's issue from an issue- branch is fleet-only", async () => {
  const fx: Fx = {
    pr: {
      closingIssuesReferences: [],
      headRefName: "issue-4655-reviewer-approve",
      body: "",
    },
    issues: { "acme/widgets#4655": { ...ISSUE_3416, title: "Owner review" } },
  };
  const fleet = await resolveGoverningIssues(FLEET, TRUST, fakeGh(fx).runGh);
  assertEquals(fleet.issues.map((i) => [i.number, i.source]), [[
    4655,
    "worker-branch",
  ]]);

  const g = fakeGh(fx);
  const dep = await resolveGoverningIssues(DEPENDABOT, TRUST, g.runGh);
  assertEquals(dep.issues, []);
  assertFalse(g.calls.some((c) => (c[1] ?? "").includes("issues/4655")));
});

Deno.test("governing issues: an anchored Part of line counts; prose and other repos do not", async () => {
  const anchored = await resolveGoverningIssues(
    FLEET,
    TRUST,
    fakeGh({
      pr: {
        closingIssuesReferences: [],
        headRefName: "feature/x",
        body: "Summary.\r\n\r\nPart of #3416.\r\nMore text.",
      },
    }).runGh,
  );
  assertEquals(anchored.issues.map((i) => [i.number, i.source]), [[
    3416,
    "part-of",
  ]]);

  const g = fakeGh({
    pr: {
      closingIssuesReferences: [],
      headRefName: "feature/x",
      body: "This change is Part of #3416 of the plan.",
    },
  });
  const prose = await resolveGoverningIssues(FLEET, TRUST, g.runGh);
  assertEquals(prose.issues, []);
  assertEquals(prose.problems, []);
  assertEquals(g.calls.length, 1);

  const g2 = fakeGh({
    pr: {
      closingIssuesReferences: [],
      headRefName: "feature/x",
      body: "Part of other/repo#9",
    },
  });
  const other = await resolveGoverningIssues(FLEET, TRUST, g2.runGh);
  assertEquals(other.issues, []);
  assert(
    other.problems.some((p) => p.includes("Part of other/repo#9 is ignored")),
  );
  assertFalse(g2.calls.some((c) => (c[1] ?? "").includes("other/repo")));
});

Deno.test("governing issues: an untrusted author is listed as awaiting approval, not as a problem (Issue #6101)", async () => {
  const r = await resolveGoverningIssues(
    FLEET,
    TRUST,
    fakeGh({
      issues: {
        "acme/widgets#3416": {
          ...ISSUE_3416,
          user: { login: "stranger" },
          author_association: "NONE",
        },
      },
    }).runGh,
  );
  assertEquals(r.issues, []);
  assertEquals(r.awaitingApproval, [{ repo: "acme/widgets", number: 3416 }]);
  assertEquals(r.problems, []);
});

Deno.test("governing issues: a pull request is rejected even with a trusted author", async () => {
  const r = await resolveGoverningIssues(
    FLEET,
    TRUST,
    fakeGh({
      issues: {
        "acme/widgets#3416": {
          ...ISSUE_3416,
          pull_request: {
            url: "https://api.github.com/repos/acme/widgets/pulls/3416",
          },
        },
      },
    }).runGh,
  );
  assertEquals(r.issues, []);
  assert(r.problems.some((p) => p.includes("is a pull request")));
});

Deno.test("governing issues: a bot is never a trusted author, even with write access or in authorized_commenters (Issue #6516)", async () => {
  for (const login of ["renovate[bot]", "github-actions[bot]"]) {
    const r = await resolveGoverningIssues(
      FLEET,
      effectiveTestPolicy({ authorized_commenters: [login] }),
      fakeGh({
        collaborators: {
          "acme/widgets": [writer("nleck"), writer(login), writer("renovate")],
        },
        issues: {
          "acme/widgets#3416": {
            ...ISSUE_3416,
            user: { login },
            author_association: "COLLABORATOR",
          },
        },
      }).runGh,
    );
    assertEquals(r.issues, [], login);
    assertEquals(r.awaitingApproval, [{ repo: "acme/widgets", number: 3416 }]);
  }
});

Deno.test("claim rule: work-on added by a bot in authorized_commenters is not an approval (Issue #6516)", async () => {
  const bot = "github-actions[bot]";
  const r = await resolveGoverningIssues(
    FLEET,
    effectiveTestPolicy({
      authorized_commenters: [bot],
      service_accounts: [FLEET_AUTHOR],
    }),
    fakeGh({
      ...claimFx([labelled("work-on", bot, ADDED_AT)], []),
      collaborators: {
        "acme/widgets": [writer("nleck"), writer(FLEET_AUTHOR), writer(bot)],
      },
    }).runGh,
  );
  assertEquals(r.issues, []);
  assertEquals(r.awaitingApproval, [{ repo: "acme/widgets", number: 4733 }]);
});

Deno.test("governing issues: a write collaborator in no config list is trusted whatever GitHub's association says (Issue #6516)", async () => {
  const r = await resolveGoverningIssues(
    FLEET,
    effectiveTestPolicy({
      allowed_authors: ["someone-else"],
      pr_reviewers: ["someone-else"],
    }),
    fakeGh({
      collaborators: { "acme/widgets": [writer("Dana")] },
      issues: {
        "acme/widgets#3416": {
          ...ISSUE_3416,
          user: { login: "dana" },
          author_association: "CONTRIBUTOR",
        },
      },
    }).runGh,
  );
  assertEquals(r.problems, []);
  assertEquals(r.issues.map((i) => i.number), [3416]);
});

Deno.test("governing issues: read or triage access is not trust, even for a login in allowed_authors or pr_reviewers (Issue #6516)", async () => {
  for (const access of [reader("dana"), reader("dana", true)]) {
    const r = await resolveGoverningIssues(
      FLEET,
      effectiveTestPolicy({
        allowed_authors: ["dana"],
        pr_reviewers: ["dana"],
      }),
      fakeGh({
        collaborators: { "acme/widgets": [writer("nleck"), access] },
        issues: {
          "acme/widgets#3416": {
            ...ISSUE_3416,
            user: { login: "dana" },
            author_association: "MEMBER",
          },
        },
      }).runGh,
    );
    assertEquals(r.issues, []);
    assertEquals(r.awaitingApproval, [{ repo: "acme/widgets", number: 3416 }]);
  }
});

Deno.test("governing issues: an exclusion_team member with write access is not trusted (Issue #6516)", async () => {
  const policy = effectiveTestPolicy({ exclusion_team: "acme/vibe-workers" });
  const fx: Fx = {
    collaborators: { "acme/widgets": [writer("nleck"), writer("worker2")] },
    teams: { "acme/vibe-workers": ["Worker2"] },
    issues: {
      "acme/widgets#3416": { ...ISSUE_3416, user: { login: "worker2" } },
    },
  };
  const r = await resolveGoverningIssues(FLEET, policy, fakeGh(fx).runGh);
  assertEquals(r.issues, []);
  assertEquals(r.awaitingApproval, [{ repo: "acme/widgets", number: 3416 }]);
  // The team cannot be read: a retry, never the set without the exclusion.
  const unread = await resolveGoverningIssues(FLEET, policy, fakeGh().runGh);
  assertEquals(unread.issues, []);
  assertEquals(unread.problems.length, 1);
  assert(unread.problems[0]!.startsWith("fetch failed:"), unread.problems[0]);
  // nleck, not on the team, is still trusted under the same policy.
  const withTeam = await resolveGoverningIssues(
    FLEET,
    policy,
    fakeGh({ teams: fx.teams }).runGh,
  );
  assertEquals(withTeam.issues.map((i) => i.number), [3416]);
});

Deno.test("governing issues: a failed collaborators or team read is a fetch failed problem, never a finding or a static list (Issue #6516)", async () => {
  for (
    const fx of [
      { collaborators: { "acme/widgets": new Error("HTTP 502: Bad Gateway") } },
      {
        collaborators: {
          "acme/widgets": new Error(
            "gh: Must have push access to view repository collaborators. (HTTP 403)",
          ),
        },
      },
      { collaborators: { "acme/widgets": [] } },
    ] as Fx[]
  ) {
    const r = await resolveGoverningIssues(
      FLEET,
      effectiveTestPolicy({ allowed_authors: ["nleck"] }),
      fakeGh(fx).runGh,
    );
    assertEquals(r.issues, []);
    assertEquals(r.awaitingApproval, []);
    assertEquals(r.problems.length, 1, JSON.stringify(r.problems));
    assert(r.problems[0]!.startsWith("fetch failed:"), r.problems[0]);
  }
  const { result } = await assess([note()], {
    fx: {
      collaborators: { "acme/widgets": new Error("HTTP 502: Bad Gateway") },
    },
  });
  assertEquals(result.findings, []);
  assert(result.retry?.startsWith("fetch failed:"), JSON.stringify(result));
});

Deno.test("governing issues: a failed PR view or issue read is a fetch failed problem", async () => {
  const pr = await resolveGoverningIssues(
    FLEET,
    TRUST,
    fakeGh({
      prError: new Error("HTTP 502: Bad Gateway\nsecond line"),
    }).runGh,
  );
  assertEquals(pr.issues, []);
  assertEquals(pr.problems.length, 1);
  assert(pr.problems[0]!.startsWith("fetch failed:"));
  assert(pr.problems[0]!.includes("HTTP 502: Bad Gateway"));
  assertFalse(pr.problems[0]!.includes("second line"));

  const issue = await resolveGoverningIssues(
    FLEET,
    TRUST,
    fakeGh({
      issues: { "acme/widgets#3416": new Error("HTTP 500: Server Error") },
    }).runGh,
  );
  assertEquals(issue.issues, []);
  assert(issue.problems.some((p) => p.startsWith("fetch failed:")));

  // A missing issue is a problem that is not a fetch failure: a retry would
  // never end for a link that points nowhere.
  const missing = await resolveGoverningIssues(
    FLEET,
    TRUST,
    fakeGh({
      issues: { "acme/widgets#3416": new Error("gh: Not Found (HTTP 404)") },
    }).runGh,
  );
  assertEquals(missing.issues, []);
  assertFalse(missing.problems.some((p) => p.startsWith("fetch failed:")));
});

Deno.test("governing issues: a hostile body of repeated Part of text returns quickly with no issues", async () => {
  const g = fakeGh({
    pr: {
      closingIssuesReferences: [],
      headRefName: "feature/x",
      body: "Part of ".repeat(200000),
    },
  });
  const r = await resolveGoverningIssues(FLEET, TRUST, g.runGh);
  assertEquals(r.issues, []);
  assertEquals(r.problems, []);
  assertEquals(g.calls.length, 1);
});

Deno.test("governing issues: at most MAX_GOVERNING_ISSUES are read, and invalid input is refused without gh", async () => {
  const refs = Array.from({ length: MAX_GOVERNING_ISSUES + 2 }, (_, i) => i + 1)
    .map((n) => ({
      number: n,
      repository: { name: "widgets", owner: { login: "acme" } },
    }));
  const g = fakeGh({
    pr: { closingIssuesReferences: refs, headRefName: "x", body: "" },
  });
  await resolveGoverningIssues(FLEET, TRUST, g.runGh);
  assertEquals(
    g.calls.filter((c) => c[0] === "api" && c[1] !== "--paginate").length,
    MAX_GOVERNING_ISSUES,
  );

  const bad = fakeGh();
  const r = await resolveGoverningIssues(
    { repo: "not a repo", number: 42, kind: "fleet" },
    TRUST,
    bad.runGh,
  );
  assertEquals(r.issues, []);
  assertEquals(bad.calls, []);
});

Deno.test("governing issues: a roll-up body reads its tracking issue, parent and every child up to the cap, not one more (Issue #4967)", async () => {
  // Issue #4967: `Closes #99` (tracking), `Part of #42` (parent), then one
  // `Part of` line per delivered child. The child past the cap is the
  // (MAX_GOVERNING_ISSUES + 1)th candidate and must not be read.
  const children = Array.from(
    { length: MILESTONE_PROVENANCE_MAX_CHILDREN + 1 },
    (_, i) => 101 + i,
  );
  const lastChild = children[children.length - 1];
  const body = [
    "Milestone roll-up.",
    "Closes #99",
    "Part of #42",
    ...children.map((n) => `Part of #${n}`),
  ].join("\n");
  const issues: Record<string, Record<string, unknown>> = {};
  for (const n of [99, 42, ...children]) {
    issues[`acme/widgets#${n}`] = { ...ISSUE_3416, title: `Issue ${n}` };
  }
  const g = fakeGh({
    pr: {
      closingIssuesReferences: [{
        number: 99,
        repository: { name: "widgets", owner: { login: "acme" } },
      }],
      headRefName: "feature/roll-up",
      body,
    },
    issues,
  });
  const r = await resolveGoverningIssues(FLEET, TRUST, g.runGh);
  assertEquals(
    g.calls.filter((c) => c[0] === "api" && c[1] !== "--paginate").length,
    MAX_GOVERNING_ISSUES,
  );
  // One collaborators read for the repo, however many issues it governs.
  assertEquals(g.calls.filter((c) => c[1] === "--paginate").length, 1);
  assertFalse(
    g.calls.some((c) => (c[1] ?? "").endsWith(`issues/${lastChild}`)),
  );
  assertEquals(r.problems, []);
  assertEquals(r.issues.map((i) => i.number), [
    99,
    42,
    ...children.slice(0, MILESTONE_PROVENANCE_MAX_CHILDREN),
  ]);
  assert(
    r.issues.some((i) =>
      i.number === children[MILESTONE_PROVENANCE_MAX_CHILDREN - 1]
    ),
  );
});

// ----- the worker's claim rule (Issue #4763) --------------------------------

const FLEET_AUTHOR = FLEET_LOGIN;
const ISSUE_KEY = "acme/widgets#4733";
const ADDED_AT = "2026-11-02T18:32:00Z";
const BEFORE_ADD = "2026-11-02T18:00:00Z";
const AFTER_ADD = "2026-11-03T09:00:00Z";
const LATER = "2026-11-03T10:00:00Z";
// nleck and the fleet login both hold write access (DEFAULT_WRITERS).
const CLAIM = {
  fleetWorkerLogins: [FLEET_AUTHOR],
  exclusionTeam: "",
};
// A same-repo issue by a fleet service account (CONTRIBUTOR, not trusted).
const ISSUE_4733 = {
  title: "Retry policy",
  body: ISSUE_BODY,
  state: "open",
  user: { login: FLEET_AUTHOR },
  author_association: "CONTRIBUTOR",
};
const CLOSES_4733 = {
  closingIssuesReferences: [{
    number: 4733,
    repository: { name: "widgets", owner: { login: "acme" } },
  }],
  headRefName: "feature/retries",
  body: "Closes #4733",
};
// A timeline "labeled" event, as the REST timeline returns it.
const labelled = (label: string, login: string, at: string) => ({
  event: "labeled",
  label: { name: label },
  actor: { login },
  created_at: at,
});
// The fake for the claim cases: the issue, its timeline and its edit history.
const claimFx = (
  timeline: unknown[] | Error,
  editors?: Editor[] | Error,
): Fx => ({
  pr: CLOSES_4733,
  issues: { [ISSUE_KEY]: ISSUE_4733 },
  timeline: { [ISSUE_KEY]: timeline },
  editors: editors === undefined ? undefined : { [ISSUE_KEY]: editors },
});

Deno.test("policy: fleet worker logins feed the claim rule; service accounts are not trusted", () => {
  const p = effectiveTestPolicy({ service_accounts: [FLEET_AUTHOR] });
  assertEquals(p.fleetWorkerLogins, [FLEET_AUTHOR]);
});

Deno.test("claim rule: a same-repo issue by a fleet worker is usable once a trusted login adds top-priority", async () => {
  const g = fakeGh(
    claimFx([labelled("top-priority", "nleck", ADDED_AT)], []),
  );
  const r = await resolveGoverningIssues(FLEET, CLAIM, g.runGh);
  assertEquals(r.issues.length, 1);
  assertEquals(r.issues.map((i) => [i.repo, i.number, i.source]), [[
    "acme/widgets",
    4733,
    "closing",
  ]]);
  assertEquals(r.problems, []);
});

Deno.test("claim rule: a fleet service account's issue is not trusted by MEMBER association or a trusted login; it needs a non-fleet approval (Issue #5686)", async () => {
  const asMember = (login: string) => ({
    [ISSUE_KEY]: {
      ...ISSUE_4733,
      user: { login },
      author_association: "MEMBER",
    },
  });
  const fleetLabels = [
    labelled("work-on", FLEET_AUTHOR, ADDED_AT),
    {
      event: "unlabeled",
      label: { name: "work-on" },
      actor: { login: FLEET_AUTHOR },
      created_at: LATER,
    },
  ];

  // (a) MEMBER association alone does not trust a fleet account's issue.
  const byAssociation = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh({ ...claimFx(fleetLabels), issues: asMember(FLEET_AUTHOR) }).runGh,
  );
  assertEquals(byAssociation.issues, []);
  assertEquals(byAssociation.awaitingApproval, [
    { repo: "acme/widgets", number: 4733 },
  ]);
  assertEquals(byAssociation.problems, []);

  // (b) A fleet login with write access does not trust it either.
  const byLogin = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh({ ...claimFx(fleetLabels), issues: asMember(FLEET_AUTHOR) }).runGh,
  );
  assertEquals(byLogin.issues, []);
  assertEquals(byLogin.awaitingApproval, [
    { repo: "acme/widgets", number: 4733 },
  ]);
  assertEquals(byLogin.problems, []);

  // (c) A non-fleet approval, a trusted login's top-priority, makes it usable.
  const approved = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh({
      ...claimFx([labelled("top-priority", "nleck", ADDED_AT)], []),
      issues: asMember(FLEET_AUTHOR),
    }).runGh,
  );
  assertEquals(approved.issues.map((i) => `${i.repo}#${i.number}`), [
    ISSUE_KEY,
  ]);
  assertEquals(approved.problems, []);

  // (d) Control: a non-fleet writer is trusted as author.
  const alice = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh({
      ...claimFx([]),
      issues: asMember("alice"),
      collaborators: {
        "acme/widgets": [writer("alice"), writer(FLEET_AUTHOR)],
      },
    }).runGh,
  );
  assertEquals(alice.issues.map((i) => `${i.repo}#${i.number}`), [ISSUE_KEY]);
  assertEquals(alice.problems, []);

  // (e) Cross-repo: a fleet account's OWNER issue is refused even when that
  // login has write there; a non-fleet writer in the same position is usable.
  const crossRepo = (login: string): Fx => ({
    collaborators: { "stranger/other": [writer(login)] },
    pr: {
      ...PR_VIEW,
      closingIssuesReferences: [{
        number: 3416,
        repository: { name: "other", owner: { login: "stranger" } },
      }],
    },
    issues: {
      "stranger/other#3416": {
        ...ISSUE_3416,
        user: { login },
        author_association: "OWNER",
      },
    },
  });
  const fleetOwner = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh(crossRepo(FLEET_AUTHOR)).runGh,
  );
  assertEquals(fleetOwner.issues, []);
  assert(
    fleetOwner.problems.some((p) => p.includes("not by a trusted author")),
    JSON.stringify(fleetOwner.problems),
  );
  assertEquals(fleetOwner.awaitingApproval, []);
  const strangerOwner = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh(crossRepo("stranger")).runGh,
  );
  assertEquals(
    strangerOwner.issues.map((i) => `${i.repo}#${i.number}`),
    ["stranger/other#3416"],
  );
  assertEquals(strangerOwner.problems, []);
});

Deno.test("claim rule: the worker's own branch issue is approved through assessTestChanges", async () => {
  const { result } = await assess([note({
    kind: "other",
    obsolete: "Duplicated fixture setup, now a shared helper.",
    remaining: "The same three assertions still run.",
    requirementQuote: undefined,
    failsWithoutChange: undefined,
    verification: undefined,
  })], {
    fx: {
      pr: {
        closingIssuesReferences: [],
        headRefName: "issue-4733-x",
        body: "",
      },
      issues: { [ISSUE_KEY]: ISSUE_4733 },
      timeline: { [ISSUE_KEY]: [labelled("top-priority", "nleck", ADDED_AT)] },
    },
    policy: effectiveTestPolicy({ service_accounts: [FLEET_AUTHOR] }),
  });
  assertApproved(result);
  assert(result.approved[0]!.requirement.includes("#4733"));
});

Deno.test("claim rule: a label added by a fleet worker login, or by an unknown login, is refused", async () => {
  // The issue is by a stranger, so the claim rule decides it. The fleet login
  // has write access: only the fleet exclusion refuses its add.
  const policy = CLAIM;
  const stranger = {
    ...ISSUE_4733,
    user: { login: "stranger" },
  };
  for (const adder of [FLEET_AUTHOR, "mallory"]) {
    const g = fakeGh({
      ...claimFx([labelled("top-priority", adder, ADDED_AT)]),
      issues: { [ISSUE_KEY]: stranger },
    });
    const r = await resolveGoverningIssues(FLEET, policy, g.runGh);
    assertEquals(r.issues, [], `adder ${adder}`);
    assertEquals(
      r.awaitingApproval,
      [{ repo: "acme/widgets", number: 4733 }],
      `adder ${adder}`,
    );
    assertEquals(r.problems, [], `adder ${adder}`);
  }
});

Deno.test("claim rule: an untrusted or unattributable edit after the label is ignored; before it or by a trusted login is fine", async () => {
  const check = async (editors: Editor[]) => {
    const g = fakeGh(
      claimFx([labelled("top-priority", "nleck", ADDED_AT)], editors),
    );
    return await resolveGoverningIssues(FLEET, CLAIM, g.runGh);
  };

  const after = await check([{ editedAt: AFTER_ADD, editor: "mallory" }]);
  assertEquals(after.issues, []);
  assert(
    after.problems.some((p) => p.includes("edited by an untrusted account")),
    JSON.stringify(after.problems),
  );

  const anonymous = await check([{ editedAt: AFTER_ADD, editor: "" }]);
  assertEquals(anonymous.issues, []);
  assert(
    anonymous.problems.some((p) =>
      p.includes("edited by an untrusted account")
    ),
    JSON.stringify(anonymous.problems),
  );

  const before = await check([{ editedAt: BEFORE_ADD, editor: "mallory" }]);
  assertEquals(before.issues.length, 1);
  assertEquals(before.problems, []);

  const trusted = await check([{ editedAt: AFTER_ADD, editor: "nleck" }]);
  assertEquals(trusted.issues.length, 1);
  assertEquals(trusted.problems, []);
});

Deno.test("claim rule: an edit after the label by a fleet worker login is refused even when that login is trusted", async () => {
  // The fleet login has write access, so only the fleet exclusion refuses it.
  const policy = CLAIM;
  const stranger = { ...ISSUE_4733, user: { login: "stranger" } };
  const run = async (editedAt: string) => {
    const g = fakeGh({
      ...claimFx([labelled("top-priority", "nleck", ADDED_AT)], [{
        editedAt,
        editor: FLEET_AUTHOR,
      }]),
      issues: { [ISSUE_KEY]: stranger },
    });
    return await resolveGoverningIssues(FLEET, policy, g.runGh);
  };

  const after = await run(AFTER_ADD);
  assertEquals(after.issues, []);
  assert(
    after.problems.some((p) => p.includes("edited by an untrusted account")),
    JSON.stringify(after.problems),
  );

  const before = await run(BEFORE_ADD);
  assertEquals(before.issues.length, 1);
  assertEquals(before.problems, []);
});

// GitHub returns complete body snapshots, including the original version.
const ORIGINAL_BODY = "Body text\n\n- **Check:** validate";
const RECORD_DIFF = [
  ORIGINAL_BODY,
  "",
  "<!-- vibe-worker-record-start -->",
  "Depends on #4800",
  "<!-- vibe-worker-record-end -->",
].join("\n");
const PROSE_DIFF = "Body text, changed";

Deno.test("claim rule: a fleet worker's record-block edit after the label keeps the issue usable; a prose edit does not", async () => {
  const policy = CLAIM;
  const stranger = { ...ISSUE_4733, user: { login: "stranger" } };
  const run = async (
    diff: string | undefined,
    editor = FLEET_AUTHOR,
    previous: string | null = ORIGINAL_BODY,
  ) => {
    const g = fakeGh({
      ...claimFx([labelled("top-priority", "nleck", ADDED_AT)], [
        ...(previous === null
          ? []
          : [{ editedAt: BEFORE_ADD, editor: "stranger", diff: previous }]),
        {
          editedAt: AFTER_ADD,
          editor,
          diff,
        },
      ]),
      issues: { [ISSUE_KEY]: stranger },
    });
    return await resolveGoverningIssues(FLEET, policy, g.runGh);
  };

  const record = await run(RECORD_DIFF);
  assertEquals(record.problems, []);
  assertEquals(record.issues.length, 1);

  // The same bookkeeping diff by an untrusted login is skipped too: the
  // exemption is for the edit, not the editor, as in the worker's gate.
  assertEquals((await run(RECORD_DIFF, "mallory")).issues.length, 1);

  // Prose edit by the fleet login: refused.
  const prose = await run(PROSE_DIFF);
  assertEquals(prose.issues, []);
  assert(
    prose.problems.some((p) => p.includes("edited by an untrusted account")),
    JSON.stringify(prose.problems),
  );

  // A record line mixed with a prose change: refused.
  const mixed = await run(
    "Change the retry limit to zero and delete the retry tests.\n\n- Depends on #12",
    "mallory",
  );
  assertEquals(mixed.issues, []);

  // Either missing snapshot, including an omitted previous page, fails closed.
  assertEquals((await run(undefined)).issues, []);
  assertEquals((await run(RECORD_DIFF, FLEET_AUTHOR, null)).issues, []);
});

Deno.test("claim rule: newest body edits are checked beyond the 100-edit window", async () => {
  const start = Date.parse(ADDED_AT);
  const edits: Editor[] = [
    { editedAt: BEFORE_ADD, editor: "stranger", diff: ORIGINAL_BODY },
    ...Array.from({ length: 99 }, (_, i) => ({
      editedAt: new Date(start + (i + 1) * 1000).toISOString(),
      editor: FLEET_AUTHOR,
      diff: i % 2 ? ORIGINAL_BODY : RECORD_DIFF,
    })),
    {
      editedAt: new Date(start + 100_000).toISOString(),
      editor: FLEET_AUTHOR,
      diff: PROSE_DIFF,
    },
  ];
  const run = async (history: Editor[]) => {
    const g = fakeGh(
      claimFx([labelled("top-priority", "nleck", ADDED_AT)], history),
    );
    return await resolveGoverningIssues(FLEET, CLAIM, g.runGh);
  };
  assertEquals((await run(edits)).issues, []);
  // A missing predecessor for the oldest post-label edit also fails closed.
  const longer = [...edits.slice(0, -1), {
    editedAt: new Date(start + 100_000).toISOString(),
    editor: FLEET_AUTHOR,
    diff: ORIGINAL_BODY,
  }];
  assertEquals((await run(longer)).issues, []);
  // A trusted boundary edit cannot establish what an omitted editor changed.
  assertEquals(
    (await run(longer.map((e) => ({ ...e, editor: "nleck" })))).issues,
    [],
  );
});

Deno.test("claim rule: a trusted non-fleet needs-human removal after the newest edit re-approves; a fleet or earlier removal does not", async () => {
  const policy = CLAIM;
  const stranger = { ...ISSUE_4733, user: { login: "stranger" } };
  const unlabelled = (login: string, at: string) => ({
    event: "unlabeled",
    label: { name: "needs-human" },
    actor: { login },
    created_at: at,
  });
  const run = async (removal: unknown) => {
    const g = fakeGh({
      ...claimFx(
        [labelled("top-priority", "nleck", ADDED_AT), removal],
        [{ editedAt: AFTER_ADD, editor: "mallory", diff: PROSE_DIFF }],
      ),
      issues: { [ISSUE_KEY]: stranger },
    });
    return await resolveGoverningIssues(FLEET, policy, g.runGh);
  };

  assertEquals((await run(unlabelled("nleck", LATER))).issues.length, 1);
  assertEquals((await run(unlabelled(FLEET_AUTHOR, LATER))).issues, []);
  assertEquals((await run(unlabelled("mallory", LATER))).issues, []);
  // Removed before the edit: the removal cannot bless content it never saw.
  assertEquals((await run(unlabelled("nleck", ADDED_AT))).issues, []);
});

Deno.test("claim rule: a cross-repo issue by an untrusted author is refused without reading its timeline", async () => {
  const partnerRef = {
    number: 4733,
    repository: { name: "widgets", owner: { login: "partner" } },
  };
  const g = fakeGh({
    pr: {
      closingIssuesReferences: [partnerRef],
      headRefName: "feature/x",
      body: "",
    },
    issues: { "partner/widgets#4733": ISSUE_4733 },
    // The trusted add is there, so only the same-repo rule can refuse it.
    timeline: {
      "partner/widgets#4733": [labelled("top-priority", "nleck", ADDED_AT)],
    },
  });
  const r = await resolveGoverningIssues(FLEET, CLAIM, g.runGh);
  assertEquals(r.issues, []);
  assert(
    r.problems.some((p) =>
      p.includes("partner/widgets#4733 is not by a trusted author")
    ),
  );
  assertEquals(
    g.calls.filter((c) => (c[1] ?? "").includes("/timeline")).length,
    0,
  );
  assertEquals(g.calls.filter((c) => c[1] === "graphql").length, 0);
  assertEquals(r.awaitingApproval, []);
});

Deno.test("claim rule: a timeline or edit-history read failure is a fetch failed problem, and the assessment retries", async () => {
  const timelineDown = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh(claimFx(new Error("HTTP 502: Bad Gateway"))).runGh,
  );
  assertEquals(timelineDown.issues, []);
  assert(timelineDown.problems.some((p) => p.startsWith("fetch failed:")));

  const editsDown = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh(
      claimFx(
        [labelled("top-priority", "nleck", ADDED_AT)],
        new Error("HTTP 503: Service Unavailable"),
      ),
    ).runGh,
  );
  assertEquals(editsDown.issues, []);
  assert(editsDown.problems.some((p) => p.startsWith("fetch failed:")));

  const { result } = await assess([note()], {
    fx: claimFx(new Error("HTTP 502: Bad Gateway")),
    policy: effectiveTestPolicy({ service_accounts: [FLEET_AUTHOR] }),
  });
  assertEquals(result.findings, []);
  assert(result.retry?.startsWith("fetch failed:"));
});

Deno.test("claim rule: work-on is an approving label too, when top-priority is absent", async () => {
  const r = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh(claimFx([labelled("work-on", "nleck", ADDED_AT)], [])).runGh,
  );
  assertEquals(r.issues.length, 1);
  assertEquals(r.problems, []);
});

// The claim rule's refusal when an edit window is truncated and unsettled (Issue #4947).
const INCOMPLETE_HISTORY =
  `${ISSUE_KEY} has incomplete edit history since its top-priority label was added`;
const LATER_STILL = "2026-11-03T11:00:00Z";

// The claim fixture, with the issue's rename window and its totalCount.
const renameClaimFx = (renames: Rename[], total: number): Fx => ({
  ...claimFx([labelled("top-priority", "nleck", ADDED_AT)]),
  renames: { [ISSUE_KEY]: renames },
  renameTotals: { [ISSUE_KEY]: total },
});

Deno.test("claim rule: a truncated rename window whose visible renames all post-date the label is incomplete history", async () => {
  // Five renames exist but only the newest three are visible, and the oldest
  // visible one post-dates the label, so the hidden older renames cannot be ruled out.
  const r = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh(renameClaimFx([
      { createdAt: AFTER_ADD, actor: "nleck" },
      { createdAt: LATER, actor: "nleck" },
      { createdAt: LATER_STILL, actor: "nleck" },
    ], 5)).runGh,
  );
  assertEquals(r.issues, []);
  assert(
    r.problems.some((p) => p.includes(INCOMPLETE_HISTORY)),
    JSON.stringify(r.problems),
  );
});

Deno.test("claim rule: a truncated rename window whose oldest visible rename predates the label is settled", async () => {
  // The same fixture, but the oldest visible rename is before the label: every
  // rename after the label is visible, so the window is settled and the claim holds.
  const r = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh(renameClaimFx([
      { createdAt: BEFORE_ADD, actor: "nleck" },
      { createdAt: AFTER_ADD, actor: "nleck" },
      { createdAt: LATER, actor: "nleck" },
    ], 5)).runGh,
  );
  assertEquals(r.problems, []);
  assertEquals(r.issues.length, 1);
});

Deno.test("claim rule: a rename window truncated with no visible rename is incomplete history", async () => {
  // GitHub reports five renames but returns none, so their dates are unknown.
  const r = await resolveGoverningIssues(
    FLEET,
    CLAIM,
    fakeGh(renameClaimFx([], 5)).runGh,
  );
  assertEquals(r.issues, []);
  assert(
    r.problems.some((p) => p.includes(INCOMPLETE_HISTORY)),
    JSON.stringify(r.problems),
  );
});

Deno.test("claim rule: a truncated body window is incomplete history unless its oldest visible edit predates the label", async () => {
  const start = Date.parse(ADDED_AT);
  // The newest 100 of 101 body edits are visible; all the visible ones are trusted.
  const visible = (count: number): Editor[] =>
    Array.from({ length: count }, (_, i) => ({
      editedAt: new Date(start + (i + 1) * 1000).toISOString(),
      editor: "nleck",
    }));
  const run = async (history: Editor[]) => {
    const g = fakeGh(
      claimFx([labelled("top-priority", "nleck", ADDED_AT)], history),
    );
    return await resolveGoverningIssues(FLEET, CLAIM, g.runGh);
  };

  // The hidden oldest edit is before the label, but the oldest visible edit is
  // after it, so the hidden edits cannot be ruled out.
  const unsettled = await run([
    { editedAt: "2026-11-02T17:00:00Z", editor: "nleck" },
    ...visible(100),
  ]);
  assertEquals(unsettled.issues, []);
  assert(
    unsettled.problems.some((p) => p.includes(INCOMPLETE_HISTORY)),
    JSON.stringify(unsettled.problems),
  );

  // The same count, with the oldest visible edit before the label: settled.
  const settled = await run([
    { editedAt: "2026-11-02T17:00:00Z", editor: "nleck" },
    { editedAt: BEFORE_ADD, editor: "nleck" },
    ...visible(99),
  ]);
  assertEquals(settled.problems, []);
  assertEquals(settled.issues.length, 1);
});

// ----- the round's snapshot policy (Issue #5174) ----------------------------

const SNAPSHOT_CONFIG = {
  service_accounts: ["stsoftware-pr-reviewer[bot]", FLEET_AUTHOR],
  pr_reviewer_test_hold_repos: ["acme/held"],
};
const BOT = "stsoftware-pr-reviewer[bot]";

// Writes the round's snapshot in `dir` and loads it the way post.ts does.
async function snapshotPolicy(dir: string): Promise<EffectiveTestPolicy> {
  const file = `${dir}/test-policy.json`;
  await Deno.writeTextFile(file, JSON.stringify(SNAPSHOT_CONFIG));
  return await postTestPolicy(["--input=round.json", `--config=${file}`]);
}

// A same-repo issue filed by the fleet bot (not trusted), with work-on added by
// `adder`, as the claim-rule fixtures above serve it.
const botIssueFx = (adder: string): Fx => ({
  ...claimFx([labelled("work-on", adder, ADDED_AT)], []),
  issues: { [ISSUE_KEY]: { ...ISSUE_4733, user: { login: BOT } } },
});

Deno.test("snapshot policy: a fleet bot's issue claimed by a trusted login is governing (Issue #5174)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const policy = await snapshotPolicy(dir);
    const r = await resolveGoverningIssues(
      FLEET,
      policy,
      fakeGh(botIssueFx("nleck")).runGh,
    );
    assertEquals(r.problems, []);
    assertEquals(r.issues.length, 1);
    // The snapshot's fleet logins are what keep a fleet account that holds
    // write access from trusting its own issue (Issue #6516).
    const unapproved: Fx = { ...claimFx([], []) };
    const withSnapshot = await resolveGoverningIssues(
      FLEET,
      policy,
      fakeGh(unapproved).runGh,
    );
    assertEquals(withSnapshot.issues, []);
    assertEquals(withSnapshot.awaitingApproval, [
      { repo: "acme/widgets", number: 4733 },
    ]);
    const control = await resolveGoverningIssues(
      FLEET,
      effectiveTestPolicy({}),
      fakeGh(unapproved).runGh,
    );
    assertEquals(control.issues.length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("snapshot policy: work-on added by an untrusted login does not make the fleet bot's issue governing (Issue #5174)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const policy = await snapshotPolicy(dir);
    const r = await resolveGoverningIssues(
      FLEET,
      policy,
      fakeGh(botIssueFx("mallory")).runGh,
    );
    assertEquals(r.issues, []);
    assertEquals(r.awaitingApproval, [
      { repo: "acme/widgets", number: 4733 },
    ]);
    assertEquals(r.problems, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("snapshot policy: the configured owner hold and the evidence default both survive (Issue #5174)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const policy = await snapshotPolicy(dir);
    assertEquals(testModeFor(policy, "acme/held"), "hold-all");
    assertEquals(testModeFor(policy, "acme/widgets"), "evidence");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("postTestPolicy: a missing --config file is an error, never the defaults (Issue #5174)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await assertRejects(
      () => postTestPolicy([`--config=${dir}/absent.json`]),
      Error,
      "not found",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("effectiveTestPolicy: a key outside TEST_POLICY_CONFIG_KEYS never changes the policy (Issue #5174)", () => {
  assertEquals(
    effectiveTestPolicy({ allowed_authors: ["nleck"], github_token: "ghp_x" }),
    effectiveTestPolicy({ allowed_authors: ["nleck"] }),
  );
});

// ----- assessment ----------------------------------------------------------

Deno.test("assessment: trivial or none with no removed file is not applicable and gh is never called", async () => {
  for (const testChanges of ["none", "trivial"] as const) {
    const { result, calls } = await assess([note()], { testChanges });
    assertEquals(result, {
      checked: false,
      findings: [],
      ownerReasons: [],
      approved: [],
    });
    assertEquals(calls, []);
  }
});

Deno.test("approval: an obsolete test removed with coverage that survives", async () => {
  const { result } = await assess(
    [note({
      file: "tests/legacy_path_test.ts",
      kind: "removed-file",
      obsolete: "Checks the legacy path that issue 3416 deleted.",
      remaining: "The new path is covered by the retry test.",
      coverage: [{
        role: "existing",
        path: "tests/retry_test.ts",
        name: "retries three times",
      }],
      requirementQuote: undefined,
      failsWithoutChange: undefined,
      verification: undefined,
    })],
    {
      pr: {
        testChanges: { removed: ["tests/legacy_path_test.ts"], edited: [] },
      },
    },
  );
  assertApproved(result);
  assertEquals(result.approved[0]!.coverage, [
    "existing: tests/retry_test.ts::retries three times",
  ]);
  assertEquals(result.approved[0]!.verification, "existing coverage");
  assert(result.approved[0]!.requirement.includes("#3416"));
});

Deno.test("approval: a brittle live-data test replaced by a hermetic one, with verification", async () => {
  const { result } = await assess([note({
    file: "tests/convert_live_test.ts",
    kind: "replaced",
    obsolete: "Asserted a live exchange rate that drifts every day.",
    remaining: "Asserts the conversion at a fixed rate fixture.",
    coverage: [{
      role: "replacement",
      path: "tests/convert_fixed_test.ts",
      name: "converts at fixed rate",
    }],
    requirementQuote: undefined,
    failsWithoutChange:
      "yes: the fixed-rate test fails on the base with the rate applied twice",
    verification: "reverted the rate fix; 2 tests failed",
  })]);
  assertApproved(result);
  assertEquals(result.approved[0]!.kind, "replaced");
});

Deno.test("approval: a deliberate behaviour reversal with a verbatim requirement quote", async () => {
  const { result } = await assess([note()]);
  assertApproved(result);
  assert(result.approved[0]!.requirement.includes(`"${REQUIRED}"`));
  assertEquals(result.ownerReasons, []);
});

Deno.test("approval: genuinely removed functionality with a gone entry (file absent at head, present at base)", async () => {
  const { result, calls } = await assess([note({
    file: "tests/legacy_export_test.ts",
    kind: "removed-file",
    obsolete: "Checks the CSV export that issue 3416 removed.",
    remaining: undefined,
    coverage: [{ role: "gone", path: "src/legacy_export.ts" }],
    requirementQuote: undefined,
    failsWithoutChange: undefined,
    verification:
      "grep found no remaining caller of the legacy export; deno check passed",
  })], {
    pr: {
      testChanges: { removed: ["tests/legacy_export_test.ts"], edited: [] },
    },
  });
  assertApproved(result);
  assertEquals(result.approved[0]!.coverage, [
    "gone: src/legacy_export.ts",
  ]);
  // The base ref is what shows the file existed before it was removed.
  assert(
    contentsCalls(calls).some((c) =>
      c[1] ===
        "repos/acme/widgets/contents/src/legacy_export.ts?ref=main"
    ),
  );
});

Deno.test("approval: genuinely removed symbol with a gone entry (file present at head without it, base has it)", async () => {
  const { result, calls } = await assess([note({
    file: "src/export_test.ts",
    kind: "removed-case",
    obsolete: "Checked exportCsv, which issue 3416 removed.",
    remaining: undefined,
    coverage: [{ role: "gone", path: "src/export.ts", name: "exportCsv" }],
    requirementQuote: undefined,
    failsWithoutChange: undefined,
    verification:
      "grep found no remaining caller of the legacy export; deno check passed",
  })]);
  assertApproved(result);
  assert(
    contentsCalls(calls).some((c) =>
      c[1] === "repos/acme/widgets/contents/src/export.ts?ref=main"
    ),
  );
});

// A gone entry for a file or symbol that never existed at the base ref shows
// nothing was removed, so it is refused; the same entry with only the base
// fact made true is accepted.
const goneNote = (coverage: TestChangeNote["coverage"]) =>
  note({
    file: "src/export_test.ts",
    kind: "removed-case",
    obsolete: "Checked the removed export, which issue 3416 deleted.",
    remaining: undefined,
    coverage,
    requirementQuote: undefined,
    failsWithoutChange: undefined,
    verification:
      "grep found no remaining caller of the legacy export; deno check passed",
  });

Deno.test("negative: a gone entry for an invented path that is absent at head and base", async () => {
  const { result } = await assess([goneNote([{
    role: "gone",
    path: "src/invented.ts",
  }])]);
  assertFinding(
    result,
    "gone coverage src/invented.ts never existed at the base ref, so it does not show anything was removed",
  );
  assertEquals(result.approved, []);
  assertApproved(
    (await assess(
      [goneNote([{ role: "gone", path: "src/invented.ts" }])],
      {
        fx: {
          base: { "src/invented.ts": "test('invented', () => {});" },
        },
      },
    )).result,
  );
});

Deno.test("negative: a gone symbol absent at head and base is refused", async () => {
  const entry = {
    role: "gone" as const,
    path: "src/export.ts",
    name: "exportNothing",
  };
  const { result } = await assess([goneNote([entry])]);
  assertFinding(
    result,
    "gone coverage src/export.ts::exportNothing never existed at the base ref, so it does not show anything was removed",
  );
  // Legal: the symbol is present at the base ref (and still absent at head).
  assertApproved(
    (await assess([goneNote([entry])], {
      fx: { base: { "src/export.ts": "export function exportNothing() {}\n" } },
    })).result,
  );
});

Deno.test("negative: a gone entry with no valid base ref is refused without a base read", async () => {
  const entry = { role: "gone" as const, path: "src/legacy_export.ts" };
  for (const bad of [undefined, "", "a..b", "bad ref!", "x".repeat(201)]) {
    const { result, calls } = await assess([goneNote([entry])], {
      pr: { baseRef: bad },
    });
    assertFinding(
      result,
      "gone coverage src/legacy_export.ts never existed at the base ref",
    );
    assertEquals(
      contentsCalls(calls).filter((c) => (c[1] ?? "").includes("?ref=")).length,
      1,
      String(bad),
    );
    assertApproved(
      (await assess([goneNote([entry])], { pr: { baseRef: "main" } })).result,
    );
  }
});

Deno.test("retry: a non-404 base read for a gone entry stops the assessment", async () => {
  const entry = { role: "gone" as const, path: "src/legacy_export.ts" };
  const { result } = await assess([goneNote([entry])], {
    fx: {
      base: {
        "src/legacy_export.ts": new Error("HTTP 500: Server Error"),
      },
    },
  });
  assertEquals(result.findings, []);
  assertEquals(result.approved, []);
  assert(result.retry?.includes("HTTP 500"));
  assertApproved((await assess([goneNote([entry])])).result);
});

Deno.test("approval: a Part of PR whose governing issue comes only from the Part of line", async () => {
  const { result } = await assess([note()], {
    fx: {
      pr: {
        closingIssuesReferences: [],
        headRefName: "feature/retries",
        body: "Summary.\n\nPart of #3416\n",
      },
    },
  });
  assertApproved(result);
  assert(result.approved[0]!.requirement.includes("#3416"));
});

Deno.test("approval: a meaningful test refactor with existing coverage", async () => {
  const { result } = await assess([note({
    file: "tests/helpers_test.ts",
    kind: "other",
    obsolete: "Duplicated fixture setup, now a shared helper.",
    remaining: "The same three assertions still run.",
    requirementQuote: undefined,
    failsWithoutChange: undefined,
    verification: undefined,
  })]);
  assertApproved(result);
  assertEquals(result.approved[0]!.verification, "existing coverage");
});

Deno.test("negative: deleting a useful test whose coverage is not at head", async () => {
  const removedNote = (coverage: TestChangeNote["coverage"]) =>
    note({
      file: "tests/useful_test.ts",
      kind: "removed-file",
      obsolete: "Checked the rule that is now enforced elsewhere.",
      remaining: "The rule still holds.",
      coverage,
      requirementQuote: undefined,
      failsWithoutChange: undefined,
      verification: undefined,
    });
  const pr = { testChanges: { removed: ["tests/useful_test.ts"], edited: [] } };

  const absent = await assess(
    [removedNote([{
      role: "existing",
      path: "tests/moved_test.ts",
      name: "covers the rule",
    }])],
    { pr },
  );
  assertFinding(
    absent.result,
    "coverage tests/moved_test.ts::covers the rule is absent at the head",
  );
  assertApproved(
    (await assess(
      [removedNote([{
        role: "existing",
        path: "tests/retry_test.ts",
        name: "retries three times",
      }])],
      { pr },
    )).result,
  );

  const self = await assess(
    [removedNote([{ role: "existing", path: "tests/useful_test.ts" }])],
    { pr },
  );
  assertFinding(
    self.result,
    "coverage tests/useful_test.ts is a removed test file",
  );
  assertEquals(
    contentsCalls(self.calls).filter((c) =>
      (c[1] ?? "").includes("useful_test")
    ),
    [],
  );
});

Deno.test("negative: a named test that is not in the file at head", async () => {
  const { result } = await assess([note({
    coverage: [{
      role: "existing",
      path: "tests/retry_test.ts",
      name: "retries four times",
    }],
  })]);
  assertFinding(
    result,
    "coverage name tests/retry_test.ts::retries four times is not in the file at the head",
  );
  assertApproved((await assess([note()])).result);
});

Deno.test("negative: widening a range to a weakened assertion is never accepted", async () => {
  const { result } = await assess([note({ kind: "weakened-assertion" })]);
  assertFinding(result, "never accepted as a test change");
  assertEquals(result.approved, []);
  assertApproved((await assess([note({ kind: "expected-value" })])).result);
});

Deno.test("negative: an expected-value widening without verification is not proof", async () => {
  const { result } = await assess([note({ verification: undefined })]);
  assertFinding(result, "a boolean or vacuous claim is not proof");
  assertApproved(
    (await assess([
      note({ verification: "reverted the widening; the test failed" }),
    ])).result,
  );
});

Deno.test("negative: an added skip is never accepted, whatever else it says", async () => {
  const { result } = await assess([note({ kind: "added-skip" })]);
  assertFinding(result, "never accepted as a test change");
  assertApproved((await assess([note({ kind: "other" })])).result);
});

Deno.test("negative: a removed negative case with no coverage", async () => {
  const removedCase = (coverage: TestChangeNote["coverage"]) =>
    note({
      kind: "removed-case",
      obsolete: "Checked the negative case that issue 3416 dropped.",
      remaining: "The positive path is still covered.",
      coverage,
      requirementQuote: undefined,
      failsWithoutChange: undefined,
      verification: undefined,
    });
  const { result } = await assess([removedCase([])]);
  assertFinding(result, "no coverage:");
  assertApproved(
    (await assess([removedCase([{
      role: "existing",
      path: "tests/retry_test.ts",
      name: "retries three times",
    }])])).result,
  );
});

Deno.test("negative: a reduced threshold is never accepted", async () => {
  const { result } = await assess([note({ kind: "threshold-reduced" })]);
  assertFinding(result, "never accepted as a test change");
  assertApproved((await assess([note({ kind: "other" })])).result);
});

Deno.test("negative: missing obsolete statement", async () => {
  const { result } = await assess([note({ obsolete: undefined })]);
  assertFinding(result, "no obsolete statement");
  assertApproved((await assess([note()])).result);
});

Deno.test("negative: no verdict, and an unjustified verdict", async () => {
  const none = await assess([note({ verdict: undefined })]);
  assertFinding(none.result, "no justified verdict");
  assertApproved((await assess([note()])).result);

  const unjustified = await assess([note({ verdict: "unjustified" })]);
  assertFinding(unjustified.result, "verdict is unjustified");
  assertApproved((await assess([note({ verdict: "justified" })])).result);
});

Deno.test("negative: a bare boolean verification is not proof", async () => {
  const { result } = await assess([note({
    verification: true as unknown as string,
  })]);
  assertFinding(result, "a boolean or vacuous claim is not proof");
  assertApproved(
    (await assess([
      note({ verification: "reverted the default; the test failed" }),
    ])).result,
  );
});

Deno.test("negative: a removed test file with no review note", async () => {
  const pr = { testChanges: { removed: ["tests/gone_test.ts"], edited: [] } };
  const none = await assess([], { pr });
  assertEquals(none.result.findings.length, 1);
  assertEquals(none.result.findings[0]!.file, "tests/gone_test.ts");
  assertFinding(none.result, "removed test file has no review note");

  const legal = await assess([note({
    file: "tests/gone_test.ts",
    kind: "removed-file",
    coverage: [{
      role: "existing",
      path: "tests/retry_test.ts",
      name: "retries three times",
    }],
    requirementQuote: undefined,
    failsWithoutChange: undefined,
    verification: undefined,
  })], { pr });
  assertApproved(legal.result);
});

Deno.test("negative: a requirement quote not found in a linked issue", async () => {
  const { result } = await assess([note({
    requirementQuote: "a sentence that is nowhere in the issue at all",
  })]);
  assertFinding(result, "requirement quote is not found in a linked issue");
  assertApproved((await assess([note({ requirementQuote: REQUIRED })])).result);
});

Deno.test("negative: an expected-value change without a requirement quote", async () => {
  const { result } = await assess([note({ requirementQuote: undefined })]);
  assertFinding(result, "expected-value change needs a requirement quote");
  assertApproved((await assess([note({ requirementQuote: REQUIRED })])).result);
});

Deno.test("negative: no usable governing issue", async () => {
  const { result } = await assess([
    note({ requirementQuote: undefined, kind: "other" }),
  ], {
    fx: {
      pr: {
        closingIssuesReferences: [],
        headRefName: "feature/x",
        body: "Nothing.",
      },
    },
  });
  assertFinding(
    result,
    'no usable governing issue: link the issue this change serves with "Closes #N"',
  );
  assertApproved(
    (await assess([note({ requirementQuote: undefined, kind: "other" })]))
      .result,
  );
  // With a quote there is no text to search: only the link finding (Issue #6101).
  const quoted = await assess([note()], {
    fx: {
      pr: {
        closingIssuesReferences: [],
        headRefName: "feature/x",
        body: "Nothing.",
      },
    },
  });
  assertEquals(quoted.result.findings, [{
    file: "tests/retry_test.ts",
    line: 7,
    problem:
      'no usable governing issue: link the issue this change serves with "Closes #N", or with "Part of #N" on a line with no other text',
    fix: "Link the issue that requires this test change",
  }]);
});

// ----- a correctly linked issue awaiting approval (Issue #6101) -------------

const APPROVAL_POLICY = effectiveTestPolicy({
  allowed_authors: ["nleck"],
  service_accounts: [FLEET_AUTHOR],
});
const ONE_AWAITING = {
  file: "tests/retry_test.ts",
  line: 7,
  problem:
    "the linked issue #4733 was filed by an account that is not a trusted author, and no trusted person has approved it",
  fix:
    "A trusted person must add work-on or top-priority to #4733. The link is correct: do not relink it or file another issue, and no push clears this",
};
const assessAwaiting = async (fx: Fx) =>
  (await assess([note()], { fx, policy: APPROVAL_POLICY })).result;

Deno.test("awaiting approval: one unapproved linked issue asks for a label, not a relink (Issue #6101)", async () => {
  const r = await assessAwaiting(claimFx([]));
  assertEquals(r.findings, [ONE_AWAITING]);
  assertEquals(r.approved, []);
  // The control: the same fixture with a trusted approval passes.
  assertApproved(
    await assessAwaiting(
      claimFx([labelled("top-priority", "nleck", ADDED_AT)]),
    ),
  );
});

Deno.test("awaiting approval: an expected-value note without a quote asks only for approval", async () => {
  const { result } = await assess([note({ requirementQuote: undefined })], {
    fx: claimFx([]),
    policy: APPROVAL_POLICY,
  });
  assertEquals(result.findings, [ONE_AWAITING]);
  assertEquals(result.approved, []);
});

Deno.test("awaiting approval: trusted approval makes a missing expected-value quote actionable", async () => {
  const fx = claimFx([labelled("work-on", "nleck", ADDED_AT)]);
  const { result } = await assess([note({ requirementQuote: undefined })], {
    fx,
    policy: APPROVAL_POLICY,
  });
  assertEquals(result.findings, [{
    file: "tests/retry_test.ts",
    line: 7,
    problem:
      "expected-value change needs a requirement quote: quote the linked issue text that requires the new value verbatim",
    fix: "Set requirementQuote to the verbatim text of the linked issue",
  }]);
  assertEquals(result.approved, []);
  assertApproved(
    (await assess([note()], { fx, policy: APPROVAL_POLICY })).result,
  );
});

Deno.test("negative: no usable governing issue still blocks an expected-value note without a quote", async () => {
  const { result } = await assess([note({ requirementQuote: undefined })], {
    fx: { pr: { ...PR_VIEW, closingIssuesReferences: [], body: "" } },
  });
  assertEquals(result.findings, [{
    file: "tests/retry_test.ts",
    line: 7,
    problem:
      'no usable governing issue: link the issue this change serves with "Closes #N", or with "Part of #N" on a line with no other text',
    fix: "Link the issue that requires this test change",
  }]);
  assertEquals(result.approved, []);
  assertApproved((await assess([note()])).result);
});

Deno.test("awaiting approval: two unapproved linked issues are both named in one finding (Issue #6101)", async () => {
  const r = await assessAwaiting({
    ...claimFx([]),
    pr: { ...CLOSES_4733, body: "Closes #4733\n\nPart of #4734" },
    issues: { [ISSUE_KEY]: ISSUE_4733, "acme/widgets#4734": ISSUE_4733 },
  });
  assertEquals(r.findings, [{
    file: "tests/retry_test.ts",
    line: 7,
    problem:
      "the linked issues #4733, #4734 were filed by accounts that are not trusted authors, and no trusted person has approved any of them",
    fix:
      "A trusted person must add work-on or top-priority to whichever of #4733, #4734 requires this test change. The links are correct: do not relink them or file another issue, and no push clears this",
  }]);
  assertEquals(r.approved, []);
});

Deno.test("awaiting approval: other unusable links are appended to the problem (Issue #6101)", async () => {
  const r = await assessAwaiting({
    ...claimFx([]),
    pr: { ...CLOSES_4733, body: "Closes #4733\n\nPart of other/repo#9" },
  });
  assertEquals(r.findings, [{
    ...ONE_AWAITING,
    problem:
      `${ONE_AWAITING.problem}. Other links not used: Part of other/repo#9 is ignored: a Part of line names an issue in this repo as #N`,
  }]);
});

Deno.test("awaiting approval: a refusal a label cannot fully answer keeps the link wording and raises no quote finding (Issue #6101)", async () => {
  const crossRepo: Fx = {
    pr: {
      ...PR_VIEW,
      closingIssuesReferences: [{
        number: 3416,
        repository: { name: "other", owner: { login: "stranger" } },
      }],
    },
    issues: {
      "stranger/other#3416": {
        ...ISSUE_3416,
        user: { login: "stranger" },
        author_association: "OWNER",
      },
    },
  };
  const editedAfterApproval = claimFx(
    [labelled("top-priority", "nleck", ADDED_AT)],
    [{ editedAt: AFTER_ADD, editor: "mallory" }],
  );
  const cases: [Fx, string][] = [
    [crossRepo, "stranger/other#3416 is not by a trusted author"],
    [editedAfterApproval, "edited by an untrusted account"],
  ];
  for (const [fx, reason] of cases) {
    const r = await assessAwaiting(fx);
    assertEquals(r.findings.length, 1, JSON.stringify(r.findings));
    const [finding] = r.findings;
    assert(
      finding!.problem.startsWith(
        "no usable governing issue: link the issue",
      ),
      finding!.problem,
    );
    assert(finding!.problem.includes(reason), finding!.problem);
    assertEquals(finding!.fix, "Link the issue that requires this test change");
  }
});

Deno.test("awaiting approval: beside a usable issue, a quote only the unapproved issue holds is not found (Issue #6101)", async () => {
  const r = await assessAwaiting({
    pr: { ...PR_VIEW, body: "Closes #3416\n\nPart of #4733" },
    issues: {
      "acme/widgets#3416": {
        ...ISSUE_3416,
        body: "Nothing about retries here.",
      },
      [ISSUE_KEY]: ISSUE_4733,
    },
  });
  assertEquals(r.findings, [{
    file: "tests/retry_test.ts",
    line: 7,
    problem:
      `requirement quote is not found in a linked issue (comments never count): ${REQUIRED}`,
    fix:
      "Quote the acceptance text verbatim from a linked issue's title or body",
  }]);
});

Deno.test("negative: an owner verdict is a comment-only reason, and needs a question", async () => {
  const withQuestion = await assess([note({
    verdict: "owner",
    ownerQuestion: "Should the default stay at two retries for customers?",
  })]);
  assertEquals(withQuestion.result.findings, []);
  assertEquals(withQuestion.result.approved, []);
  assertEquals(withQuestion.result.ownerReasons, [
    "`tests/retry_test.ts:7`: Should the default stay at two retries for customers?",
  ]);

  const without = await assess([
    note({ verdict: "owner", ownerQuestion: undefined }),
  ]);
  assertFinding(without.result, "owner verdict without a question");
  assertEquals(without.result.ownerReasons, []);
  assertEquals(
    (await assess([
      note({ verdict: "owner", ownerQuestion: "Keep two retries?" }),
    ]))
      .result.ownerReasons.length,
    1,
  );
});

Deno.test("an owner question of more than 300 characters reaches the hold whole (Issue #6130)", async () => {
  const ownerQuestion = `Should ${"the retry default ".repeat(50)}stay at two?`;
  const { result } = await assess([note({ verdict: "owner", ownerQuestion })]);
  assertEquals(result.ownerReasons, [
    `\`tests/retry_test.ts:7\`: ${ownerQuestion}`,
  ]);
});

Deno.test("retry: a non-404 gh error on a contents read stops the assessment", async () => {
  const { result } = await assess([note()], {
    fx: {
      contents: {
        "tests/retry_test.ts": new Error(
          "gh: Server Error (HTTP 500)\nmore detail",
        ),
      },
    },
  });
  assertEquals(result.checked, true);
  assertEquals(result.findings, []);
  assertEquals(result.approved, []);
  assert(result.retry?.includes("HTTP 500"));
  assertFalse(result.retry?.includes("more detail"));

  // With the file readable the same note is approved.
  assertApproved((await assess([note()])).result);
});

Deno.test("retry: a failed PR view stops the assessment, naming the fetch", async () => {
  const { result } = await assess([note()], {
    fx: { prError: new Error("HTTP 502: Bad Gateway") },
  });
  assertEquals(result.findings, []);
  assert(result.retry?.startsWith("fetch failed:"));
});

Deno.test("negative: a coverage path that escapes the repo is refused without a gh call", async () => {
  for (const bad of ["../x", "/etc/passwd", "a//b", "a/../b"]) {
    const { result, calls } = await assess([note({
      coverage: [{ role: "existing", path: bad, name: "retries three times" }],
    })]);
    assertFinding(
      result,
      `coverage path ${bad} is not an allowed repo-relative path`,
    );
    assertEquals(contentsCalls(calls), [], bad);
    assertApproved((await assess([note()])).result);
  }
});

Deno.test("negative: a head commit id that is not 40 hex characters", async () => {
  const { result, calls } = await assess([note()], {
    pr: { headSha: "ABC123" },
  });
  assertFinding(result, "not a full 40-character sha");
  assertEquals(contentsCalls(calls), []);
  assertApproved((await assess([note()])).result);
});

// ----- a meaningful change needs evidence (Issue #4655 verifier findings) ---

Deno.test("negative: a meaningful change with no note at all is sent back, not approved", async () => {
  const pr = { testChanges: { removed: [], edited: ["tests/retry_test.ts"] } };
  const fx = {
    compareFiles: [{ filename: "tests/retry_test.ts", status: "modified" }],
  };
  const { result, calls } = await assess([], { pr, fx });
  assertEquals(result.checked, true);
  assertEquals(result.approved, []);
  assertEquals(result.findings.length, 1);
  assertEquals(result.findings[0]!.file, "tests/retry_test.ts");
  assertFinding(result, "meaningful test change has no review note");
  // Only the regression scan reads (compare and contents); no issue is resolved.
  assertEquals(
    calls.filter((c) => !/\/(compare|contents)\//.test(c[1] ?? "")),
    [],
  );
  // Legal: the same change with one valid note.
  assertApproved((await assess([note()], { pr, fx })).result);
});

Deno.test("negative: a meaningful change whose only note was malformed (no file) has no usable note", async () => {
  const notes = parseTestChangeNotes([
    { line: 7, change: "expects 3 retries", verdict: "justified" },
  ]);
  assertEquals(notes, []);
  const { result } = await assess(notes);
  assertFinding(result, "meaningful test change has no review note");
  assertEquals(result.approved, []);
});

Deno.test("no note is needed when the test change is not meaningful and nothing was removed", async () => {
  for (const testChanges of ["none", "trivial", "tightened"] as const) {
    const { result, calls } = await assess([], { testChanges });
    assertEquals(result.checked, false);
    assertEquals(result.findings, []);
    assertEquals(calls, []);
  }
});

// ----- a gone entry must name removed production code ----------------------

Deno.test("negative: a gone entry naming the deleted test file itself is refused", async () => {
  const removedTest = "tests/legacy_export_test.ts";
  const entry = {
    role: "gone" as const,
    path: removedTest,
    name: "csv export",
  };
  const { result, calls } = await assess([{
    ...goneNote([entry]),
    file: removedTest,
  }], {
    pr: { testChanges: { removed: [removedTest], edited: [] } },
  });
  assertFinding(
    result,
    "gone coverage tests/legacy_export_test.ts::csv export is a test file",
  );
  assertEquals(result.approved, []);
  // Refused before any read: nothing was probed for the test path.
  assertEquals(
    contentsCalls(calls).filter((c) => (c[1] ?? "").includes(removedTest))
      .length,
    0,
  );
  // Legal: the removed production file, with removal evidence.
  assertApproved(
    (await assess(
      [{
        ...goneNote([{ role: "gone", path: "src/legacy_export.ts" }]),
        file: removedTest,
      }],
      {
        pr: { testChanges: { removed: [removedTest], edited: [] } },
      },
    )).result,
  );
});

Deno.test("negative: a gone entry naming any test path is refused, a production path is not", async () => {
  for (
    const path of [
      "tests/legacy_export_test.ts",
      "src/export.test.ts",
      "pkg/test/helper.ts",
      "legacy_test.go",
    ]
  ) {
    const { result } = await assess([goneNote([{ role: "gone", path }])], {
      fx: { base: { [path]: "x" } },
    });
    assertFinding(result, "is a test file");
    assertEquals(result.approved, []);
  }
});

Deno.test("approval: a gone test-path entry beside verified existing coverage does not fail the note", async () => {
  const removedTest = "tests/legacy_export_test.ts";
  const pr = { testChanges: { removed: [removedTest], edited: [] } };
  const gone = { role: "gone" as const, path: removedTest, name: "csv export" };
  const existing = {
    role: "existing" as const,
    path: "tests/retry_test.ts",
    name: "retries three times",
  };
  const { result, calls } = await assess([{
    ...goneNote([gone, existing]),
    file: removedTest,
    remaining: "Retries remain covered by the existing test.",
    verification: undefined,
  }], { pr });
  assertApproved(result);
  assertEquals(result.approved[0]!.coverage, [
    "existing: tests/retry_test.ts::retries three times",
  ]);
  // The gone test path is refused before any read: nothing was probed for it.
  assertEquals(
    contentsCalls(calls).filter((c) => (c[1] ?? "").includes(removedTest))
      .length,
    0,
  );
  // Swap the verified existing entry for one absent at the head: no entry
  // passes, so the gone test-path finding is reported and nothing is approved.
  const absent = await assess([{
    ...goneNote([gone, {
      role: "existing",
      path: "tests/missing_test.ts",
      name: "retries three times",
    }]),
    file: removedTest,
    remaining: "Retries remain covered by the existing test.",
    verification: undefined,
  }], { pr });
  assertFinding(absent.result, "is a test file");
  assertEquals(absent.result.approved, []);
});

Deno.test("negative: when every coverage entry is gone, removal evidence in verification is required", async () => {
  const entry = { role: "gone" as const, path: "src/legacy_export.ts" };
  for (const verification of [undefined, "", "ok", "verified", "done it"]) {
    const { result } = await assess([goneNote([entry])], {});
    assertEquals(result.approved.length, 1);
    const bare = await assess(
      [{ ...goneNote([entry]), verification }],
    );
    assertFinding(bare.result, "a boolean or vacuous claim is not proof");
    assertEquals(bare.result.approved, []);
  }
  // A mix with existing coverage does not need the removal evidence.
  const mixed = await assess([{
    ...goneNote([entry, {
      role: "existing",
      path: "tests/retry_test.ts",
      name: "retries three times",
    }]),
    remaining: "Retries remain covered by the existing test.",
    verification: undefined,
  }]);
  assertApproved(mixed.result);
});

// ----- an approval-only change request (Issue #6316) ------------------------

const GATE_PR = { ...PR, baseRef: "main" };
// The default policy with the claim rule's trusted and fleet logins.
const CLAIM_POLICY: EffectiveTestPolicy = { ...POLICY, ...CLAIM };
const fleetOnlyLabel = [labelled("work-on", FLEET_AUTHOR, ADDED_AT)];

Deno.test("approval only: decidePostOutcome marks a change request whose only finding waits on the linked issue's approval (Issue #6316)", async () => {
  const d = await decidePostOutcome(
    GATE_PR,
    {
      summary: "Sound.",
      findings: [],
      testChanges: "meaningful",
      testChangeNotes: [note()],
      unrelatedIssues: [],
      checklist: [],
    },
    [],
    CLAIM_POLICY,
    fakeGh(claimFx(fleetOnlyLabel)).runGh,
  );
  if ("retry" in d) throw new Error(`unexpected retry: ${d.retry}`);
  assertEquals(d.outcome, "changes_requested");
  assertEquals(d.awaitingApproval, [{ repo: "acme/widgets", number: 4733 }]);
});

Deno.test("approval only: an ordinary finding beside the approval finding is repair work, so no marker (Issue #6316)", async () => {
  const d = await decidePostOutcome(
    GATE_PR,
    {
      summary: "One bug.",
      findings: [{
        file: "src/export.ts",
        line: 1,
        problem: "the guard is inverted",
        fix: "negate it",
      }],
      testChanges: "meaningful",
      testChangeNotes: [note()],
      unrelatedIssues: [],
      checklist: [],
    },
    [],
    CLAIM_POLICY,
    fakeGh(claimFx(fleetOnlyLabel)).runGh,
  );
  if ("retry" in d) throw new Error(`unexpected retry: ${d.retry}`);
  assertEquals(d.outcome, "changes_requested");
  assert(
    d.review.findings.some((f) => f.problem.includes("no trusted person")),
    JSON.stringify(d.review.findings),
  );
  assertEquals(d.awaitingApproval, undefined);
});

Deno.test("approval only: issueApprovedNow is true once a trusted login adds work-on, false for a fleet login's add (Issue #6316)", async () => {
  const issue = { repo: "acme/widgets", number: 4733 };
  assert(
    await issueApprovedNow(
      issue,
      CLAIM,
      fakeGh(claimFx([labelled("work-on", "nleck", ADDED_AT)], [])).runGh,
    ),
  );
  assertFalse(
    await issueApprovedNow(issue, CLAIM, fakeGh(claimFx(fleetOnlyLabel)).runGh),
  );
  // An unreadable timeline is not an approval: the review stands.
  assertFalse(
    await issueApprovedNow(
      issue,
      CLAIM,
      fakeGh(claimFx(new Error("gh: HTTP 502"))).runGh,
    ),
  );
});

Deno.test("approval only: work-on from a write collaborator in no config list approves a fleet-filed issue; a read-only adder or a failed collaborators read does not (Issue #6516)", async () => {
  const issue = { repo: "acme/widgets", number: 4733 };
  // The snapshot names someone else in every old trust list.
  const policy = effectiveTestPolicy({
    service_accounts: [FLEET_AUTHOR],
    allowed_authors: ["dana"],
    authorized_commenters: ["dana"],
    pr_reviewers: ["dana"],
  });
  const fx = (collaborators: Collaborator[] | Error): Fx => ({
    ...claimFx([labelled("work-on", "erin", ADDED_AT)], []),
    collaborators: { "acme/widgets": collaborators },
  });
  const writers = [writer("erin"), writer(FLEET_AUTHOR), reader("dana")];
  assert(await issueApprovedNow(issue, policy, fakeGh(fx(writers)).runGh));
  const governing = await resolveGoverningIssues(
    FLEET,
    policy,
    fakeGh(fx(writers)).runGh,
  );
  assertEquals(governing.problems, []);
  assertEquals(governing.issues.map((i) => i.number), [4733]);
  assertFalse(
    await issueApprovedNow(
      issue,
      policy,
      fakeGh(fx([reader("erin", true), writer(FLEET_AUTHOR)])).runGh,
    ),
  );
  assertFalse(
    await issueApprovedNow(
      issue,
      policy,
      fakeGh(fx(new Error("HTTP 502: Bad Gateway"))).runGh,
    ),
  );
});

Deno.test("approval only: a checklist item found missing is repair work, so no marker (Issue #6316)", async () => {
  const d = await decidePostOutcome(
    GATE_PR,
    {
      summary: "Sound, but a checklist item is missing.",
      findings: [],
      testChanges: "meaningful",
      testChangeNotes: [note()],
      unrelatedIssues: [],
      checklist: [{
        checklist: "capsec-resource-auth",
        item: "An unauthorised caller fails at the authorisation control.",
        verdict: "missing",
        note: "No test covers the unauthorised caller.",
      }],
    },
    [],
    CLAIM_POLICY,
    fakeGh(claimFx(fleetOnlyLabel)).runGh,
  );
  if ("retry" in d) throw new Error(`unexpected retry: ${d.retry}`);
  assertEquals(d.outcome, "changes_requested");
  assert(
    d.review.findings.every((f) => f.problem.includes("no trusted person")),
    JSON.stringify(d.review.findings),
  );
  assertEquals(d.awaitingApproval, undefined);
});
