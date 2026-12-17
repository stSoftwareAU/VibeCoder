/**
 * Tests for the milestone scan's detachment of post-release evidence issues
 * (Issue #5971).
 *
 * A milestone must not hold verification that waits on its own rollup, whether
 * or not the worker ever claimed the issue. GitHub is faked by a stateful gh
 * function: edits and comments are applied to the addressed repository and
 * issue, and every listing and count is derived from that state, honouring the
 * requested `--limit`.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { IssueCache } from "../lib/issue_cache.ts";
import { checkAndHandleMilestoneCompletions } from "../lib/milestone_completion.ts";
import { detachMilestoneEvidenceIssues } from "../lib/milestone_evidence_detach.ts";

const REPO = "stSoftwareAU/VibeCoder";
const MILESTONE = "Margin release";

const EVIDENCE_BODY = [
  "## Acceptance Criteria",
  "- [ ] Owner confirms the margin figure on the live IBKR account after deployment",
  "- [ ] Verify a real ChatGPT client can log in after the metadata is deployed",
].join("\n");

const MIXED_BODY = [
  "## Acceptance Criteria",
  "- Unit tests cover the order-size calculation",
  "- [ ] Owner confirms the margin figure on the live IBKR account after deployment",
].join("\n");

const CODE_ONLY_BODY = [
  "## Acceptance Criteria",
  "- Unit tests cover the order-size calculation",
  "- PWA shows the new margin column",
].join("\n");

const GATE_BODY = [
  "## Acceptance Criteria",
  "- [ ] Live trading requires owner sign-off on the real broker account",
].join("\n");

interface Row {
  repo?: string;
  number: number;
  body: string;
  milestone: string | null;
  labels?: string[];
  state?: "open" | "closed";
}

interface Fake {
  gh: (args: string[]) => Promise<string>;
  rows: Required<Row>[];
  comments: { repo: string; number: number; body: string }[];
  closedMilestones: number[];
  warnings: string[];
  infos: string[];
  log: (m: string, level?: "info" | "warn" | "error") => void;
}

/** The milestones every fake knows: title -> GitHub milestone number. */
const MILESTONES: Record<string, number> = { [MILESTONE]: 1, "v1.0": 2 };

function fake(
  input: Row[],
  hooks: {
    listingThrows?: string;
    editThrows?: string;
    commentThrows?: string;
  } = {},
): Fake {
  const rows: Required<Row>[] = input.map((r) => ({
    repo: REPO,
    labels: [],
    state: "open",
    ...r,
  }));
  const comments: Fake["comments"] = [];
  const closedMilestones: number[] = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  const repoOf = (args: string[]) => args[args.indexOf("--repo") + 1]!;
  const find = (repo: string, number: string) =>
    rows.find((r) => r.repo === repo && String(r.number) === number);
  const milestoneTitle = (ref: string) =>
    Object.keys(MILESTONES).find((t) =>
      t === ref || String(MILESTONES[t]) === ref
    );
  const gh = (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (args[0] === "issue" && args[1] === "list") {
      const repo = repoOf(args);
      const at = args.indexOf("--milestone");
      if (at >= 0 && hooks.listingThrows) {
        return Promise.reject(new Error(hooks.listingThrows));
      }
      const state = args[args.indexOf("--state") + 1];
      const limit = Number(args[args.indexOf("--limit") + 1]);
      const title = at >= 0 ? milestoneTitle(args[at + 1]!) : undefined;
      // gh lists newest first and returns no more than --limit rows.
      const listed = rows
        .filter((r) =>
          r.repo === repo && (state === "all" || r.state === state) &&
          (at < 0 || r.milestone === title)
        )
        .sort((a, b) => b.number - a.number)
        .slice(0, limit);
      return Promise.resolve(JSON.stringify(listed.map((r) => ({
        number: r.number,
        title: `Issue ${r.number}`,
        url: `https://github.com/${repo}/issues/${r.number}`,
        author: { login: "owner" },
        assignees: [],
        labels: r.labels.map((name) => ({ name })),
        createdAt: "2026-10-01T00:00:00Z",
        updatedAt: "2026-10-01T00:00:00Z",
        milestone: r.milestone === null ? null : { title: r.milestone },
        body: r.body,
      }))));
    }
    if (args[0] === "issue" && args[1] === "edit") {
      if (hooks.editThrows) return Promise.reject(new Error(hooks.editThrows));
      const row = find(repoOf(args), args[2]!);
      if (row === undefined) {
        return Promise.reject(new Error(`no such issue ${key}`));
      }
      if (args.includes("--remove-milestone")) row.milestone = null;
      return Promise.resolve("");
    }
    if (args[0] === "issue" && args[1] === "comment") {
      if (hooks.commentThrows) {
        return Promise.reject(new Error(hooks.commentThrows));
      }
      const repo = repoOf(args);
      if (find(repo, args[2]!) === undefined) {
        return Promise.reject(new Error(`no such issue ${key}`));
      }
      comments.push({
        repo,
        number: Number(args[2]),
        body: args[args.indexOf("--body") + 1]!,
      });
      return Promise.resolve("");
    }
    const milestoneApi = key.match(
      /^api repos\/([^/]+\/[^/]+)\/milestones\/(\d+)$/,
    );
    if (milestoneApi) {
      const title = milestoneTitle(milestoneApi[2]!);
      const open = rows.filter((r) =>
        r.repo === milestoneApi[1] && r.state === "open" &&
        r.milestone === title
      ).length;
      return Promise.resolve(JSON.stringify({ open_issues: open }));
    }
    const childApi = key.match(
      /^api repos\/([^/]+\/[^/]+)\/issues\?milestone=(\d+)&state=open/,
    );
    if (childApi) {
      const title = milestoneTitle(childApi[2]!);
      return Promise.resolve(JSON.stringify(
        rows.filter((r) =>
          r.repo === childApi[1] && r.state === "open" && r.milestone === title
        ).map((r) => ({
          number: r.number,
          title: `Issue ${r.number}`,
          body: r.body,
          user: { login: "owner" },
        })),
      ));
    }
    if (/^api repos\/[^ ]+\/milestones(\?|$)/.test(key)) {
      return Promise.resolve(JSON.stringify(
        Object.entries(MILESTONES).map(([title, number]) => ({
          title,
          number,
          created_at: "2026-01-01T00:00:00Z",
          open_issues: rows.filter((r) =>
            r.state === "open" && r.milestone === title
          ).length,
        })),
      ));
    }
    if (key.includes("api repos/") && key.includes(".default_branch")) {
      return Promise.resolve("main");
    }
    // A milestone branch with nothing ahead of main: nothing to merge.
    if (/^api repos\/[^ ]+\/branches\/milestone\//.test(key)) {
      return Promise.resolve(key.split("/branches/")[1]!.split(" ")[0]!);
    }
    if (/^api repos\/[^ ]+\/compare\//.test(key)) {
      return Promise.resolve(JSON.stringify({ ahead_by: 0, files: [] }));
    }
    const close = key.match(
      /^api -X PATCH repos\/[^/]+\/[^/]+\/milestones\/(\d+) /,
    );
    if (close && key.includes("state=closed")) {
      closedMilestones.push(Number(close[1]));
      return Promise.resolve("{}");
    }
    return Promise.resolve("[]");
  };
  const log = (m: string, level?: "info" | "warn" | "error") => {
    if (level === "warn") warnings.push(m);
    else infos.push(m);
  };
  return { gh, rows, comments, closedMilestones, warnings, infos, log };
}

const rowOf = (f: Fake, number: number, repo = REPO) =>
  f.rows.find((r) => r.repo === repo && r.number === number)!;

function run(f: Fake, openMilestones: string[] = [MILESTONE]) {
  return detachMilestoneEvidenceIssues({
    repo: REPO,
    openMilestones,
    ghCommandFn: f.gh,
    log: f.log,
  });
}

Deno.test("detach 5971 - unclaimed needs-human evidence issue leaves its milestone and is told why", async () => {
  const f = fake([
    {
      number: 7,
      body: EVIDENCE_BODY,
      milestone: MILESTONE,
      labels: ["needs-human"],
    },
    // Same number in another repository must be untouched.
    {
      repo: "other/repo",
      number: 7,
      body: EVIDENCE_BODY,
      milestone: MILESTONE,
    },
  ]);
  assertEquals(await run(f), [7]);
  assertEquals(rowOf(f, 7).milestone, null);
  assertEquals(rowOf(f, 7).state, "open");
  assertEquals(rowOf(f, 7, "other/repo").milestone, MILESTONE);
  assertEquals(f.comments.length, 1);
  assertEquals(f.comments[0]!.repo, REPO);
  assertEquals(f.comments[0]!.number, 7);
  assertStringIncludes(f.comments[0]!.body, "by the milestone scan");
  assertStringIncludes(f.comments[0]!.body, "Issue #5971");
  assertStringIncludes(
    f.infos.join("\n"),
    `Detached #7 from milestone '${MILESTONE}' in ${REPO}: every acceptance criterion verifies deployed code, so the milestone completes without it (Issue #5971)`,
  );
});

Deno.test("detach 5971 - mixed, code-only and consequential-gate issues stay in the milestone", async () => {
  const f = fake([
    { number: 1, body: MIXED_BODY, milestone: MILESTONE },
    { number: 2, body: CODE_ONLY_BODY, milestone: MILESTONE },
    { number: 3, body: GATE_BODY, milestone: MILESTONE },
  ]);
  assertEquals(await run(f), []);
  assertEquals(f.rows.map((r) => r.milestone), [
    MILESTONE,
    MILESTONE,
    MILESTONE,
  ]);
  assertEquals(f.comments, []);
});

Deno.test("detach 5971 - evidence issue outside the open milestones or without one is untouched", async () => {
  const f = fake([
    { number: 1, body: EVIDENCE_BODY, milestone: "v1.0" },
    { number: 2, body: EVIDENCE_BODY, milestone: null },
  ]);
  assertEquals(await run(f), []);
  assertEquals(rowOf(f, 1).milestone, "v1.0");
  assertEquals(f.comments, []);
});

Deno.test("detach 5971 - a sole evidence child older than 250 newer unrelated open issues is detached", async () => {
  const unrelated: Row[] = Array.from({ length: 250 }, (_, i) => ({
    number: 100 + i,
    body: CODE_ONLY_BODY,
    milestone: null,
  }));
  const f = fake([
    {
      number: 7,
      body: EVIDENCE_BODY,
      milestone: MILESTONE,
      labels: ["needs-human"],
    },
    ...unrelated,
  ]);
  assertEquals(await run(f), [7]);
  assertEquals(rowOf(f, 7).milestone, null);
});

Deno.test("detach 5971 - an evidence child beyond the first 100 milestone members is detached", async () => {
  const newer: Row[] = Array.from({ length: 150 }, (_, i) => ({
    number: 100 + i,
    body: CODE_ONLY_BODY,
    milestone: MILESTONE,
  }));
  const f = fake([
    { number: 7, body: EVIDENCE_BODY, milestone: MILESTONE },
    ...newer,
  ]);
  assertEquals(await run(f), [7]);
  assertEquals(rowOf(f, 7).milestone, null);
  assertEquals(f.rows.filter((r) => r.milestone === MILESTONE).length, 150);
});

Deno.test("detach 5971 - a saturated milestone listing warns that older evidence may be missed", async () => {
  const newer: Row[] = Array.from({ length: 1000 }, (_, i) => ({
    number: 100 + i,
    body: CODE_ONLY_BODY,
    milestone: MILESTONE,
  }));
  const f = fake([
    { number: 7, body: EVIDENCE_BODY, milestone: MILESTONE },
    ...newer,
  ]);
  assertEquals(await run(f), []);
  assertEquals(rowOf(f, 7).milestone, MILESTONE);
  assertEquals(f.warnings.length, 1);
  assertStringIncludes(f.warnings[0]!, "at least 1000 open issues");
});

Deno.test("detach 5971 - a listing failure detaches nothing and names the cause", async () => {
  const f = fake(
    [{ number: 7, body: EVIDENCE_BODY, milestone: MILESTONE }],
    { listingThrows: "rate limit exceeded" },
  );
  assertEquals(await run(f), []);
  assertEquals(rowOf(f, 7).milestone, MILESTONE);
  assertEquals(f.warnings.length, 1);
  assertStringIncludes(f.warnings[0]!, MILESTONE);
  assertStringIncludes(f.warnings[0]!, "rate limit exceeded");
});

Deno.test("detach 5971 - a removal failure leaves the issue attached, uncommented and not returned", async () => {
  const f = fake(
    [{ number: 7, body: EVIDENCE_BODY, milestone: MILESTONE }],
    { editThrows: "HTTP 502 from edit" },
  );
  assertEquals(await run(f), []);
  assertEquals(rowOf(f, 7).milestone, MILESTONE);
  assertEquals(f.comments, []);
  assertEquals(f.warnings.length, 1);
  assertStringIncludes(f.warnings[0]!, "HTTP 502 from edit");
});

Deno.test("detach 5971 - a comment failure after removal still counts as detached", async () => {
  const f = fake(
    [{ number: 7, body: EVIDENCE_BODY, milestone: MILESTONE }],
    { commentThrows: "HTTP 403 from comment" },
  );
  assertEquals(await run(f), [7]);
  assertEquals(rowOf(f, 7).milestone, null);
  assertEquals(f.comments, []);
  assertEquals(f.warnings.length, 1);
  assertStringIncludes(f.warnings[0]!, "HTTP 403 from comment");
  assertStringIncludes(f.warnings[0]!, "is already out of milestone");
});

Deno.test("detach 5971 - milestone completion scan detaches evidence and lets a milestone holding only evidence complete", async () => {
  const cacheDir = await Deno.makeTempDir({ prefix: "evidence-detach-" });
  try {
    const f = fake([
      // v1.0: a closed code issue plus an unclaimed evidence issue.
      {
        number: 10,
        body: EVIDENCE_BODY,
        milestone: "v1.0",
        labels: ["needs-human"],
      },
      { number: 11, body: CODE_ONLY_BODY, milestone: "v1.0", state: "closed" },
      // Margin release: still has open code and an approval gate.
      { number: 20, body: CODE_ONLY_BODY, milestone: MILESTONE },
      { number: 21, body: GATE_BODY, milestone: MILESTONE },
      { number: 22, body: EVIDENCE_BODY, milestone: MILESTONE },
      // Same number as the evidence issue, in another repository.
      {
        repo: "other/repo",
        number: 10,
        body: EVIDENCE_BODY,
        milestone: "v1.0",
      },
    ]);
    const result = await checkAndHandleMilestoneCompletions({
      refusedLabels: ["needs-human"],
      repos: [REPO],
      ghCommandFn: f.gh,
      log: f.log,
      cache: new IssueCache(cacheDir),
      authorOptions: { fleetAuthors: ["bot"] },
    });
    assertEquals(result.ok, true);
    // Evidence issues are open and outside their milestones.
    assertEquals(rowOf(f, 10).milestone, null);
    assertEquals(rowOf(f, 10).state, "open");
    assertEquals(rowOf(f, 22).milestone, null);
    assertEquals(rowOf(f, 22).state, "open");
    assertEquals(rowOf(f, 10, "other/repo").milestone, "v1.0");
    // Code and approval-gate issues stay attached.
    assertEquals(rowOf(f, 20).milestone, MILESTONE);
    assertEquals(rowOf(f, 21).milestone, MILESTONE);
    assertEquals(
      f.comments.map((c) => c.number).sort(),
      [10, 22],
    );
    // v1.0 held only evidence besides a closed issue, so it is finalised;
    // the milestone with open code and an approval gate is not.
    assertEquals(f.closedMilestones, [MILESTONES["v1.0"]]);
    assertEquals(rowOf(f, 11).state, "closed");
  } finally {
    await Deno.remove(cacheDir, { recursive: true });
  }
});
