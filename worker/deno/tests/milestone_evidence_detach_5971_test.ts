/**
 * Tests for the milestone scan's detachment of post-release evidence issues
 * (Issue #5971).
 *
 * A milestone must not hold verification that waits on its own rollup, whether
 * or not the worker ever claimed the issue. GitHub is faked by a gh function
 * that answers by its arguments and records every call.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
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
  number: number;
  body: string;
  milestone: string | null;
  labels?: string[];
}

interface Fake {
  gh: (args: string[]) => Promise<string>;
  calls: string[][];
  warnings: string[];
  infos: string[];
  log: (m: string, level?: "info" | "warn" | "error") => void;
}

function fake(
  rows: Row[],
  hooks: {
    listing?: (milestone: string) => number[];
    listingThrows?: string;
    editThrows?: string;
    commentThrows?: string;
  } = {},
): Fake {
  const calls: string[][] = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list") {
      const at = args.indexOf("--milestone");
      if (at >= 0) {
        if (hooks.listingThrows) {
          return Promise.reject(new Error(hooks.listingThrows));
        }
        const title = args[at + 1]!;
        const numbers = hooks.listing
          ? hooks.listing(title)
          : rows.filter((r) => r.milestone === title).map((r) => r.number);
        return Promise.resolve(
          JSON.stringify(numbers.map((number) => ({ number }))),
        );
      }
      return Promise.resolve(JSON.stringify(rows.map((r) => ({
        number: r.number,
        title: `Issue ${r.number}`,
        url: `https://github.com/${REPO}/issues/${r.number}`,
        author: { login: "owner" },
        assignees: [],
        labels: (r.labels ?? []).map((name) => ({ name })),
        createdAt: "2026-10-01T00:00:00Z",
        updatedAt: "2026-10-01T00:00:00Z",
        milestone: r.milestone === null ? null : { title: r.milestone },
        body: r.body,
      }))));
    }
    if (args[0] === "issue" && args[1] === "edit") {
      if (hooks.editThrows) return Promise.reject(new Error(hooks.editThrows));
      return Promise.resolve("");
    }
    if (args[0] === "issue" && args[1] === "comment") {
      if (hooks.commentThrows) {
        return Promise.reject(new Error(hooks.commentThrows));
      }
      return Promise.resolve("");
    }
    return Promise.resolve("[]");
  };
  const log = (m: string, level?: "info" | "warn" | "error") => {
    if (level === "warn") warnings.push(m);
    else infos.push(m);
  };
  return { gh, calls, warnings, infos, log };
}

const writes = (f: Fake) =>
  f.calls.filter((c) =>
    c[0] === "issue" && (c[1] === "edit" || c[1] === "comment")
  );

function run(f: Fake, openMilestones: string[] = [MILESTONE]) {
  return detachMilestoneEvidenceIssues({
    repo: REPO,
    openMilestones,
    ghCommandFn: f.gh,
    log: f.log,
  });
}

Deno.test("detach 5971 - unclaimed needs-human evidence issue is removed, then commented", async () => {
  const f = fake([
    {
      number: 7,
      body: EVIDENCE_BODY,
      milestone: MILESTONE,
      labels: ["needs-human"],
    },
  ]);
  const detached = await run(f);
  assertEquals(detached, [7]);
  const w = writes(f);
  assertEquals(w.length, 2);
  assertEquals(w[0], [
    "issue",
    "edit",
    "7",
    "--repo",
    REPO,
    "--remove-milestone",
  ]);
  assertEquals(w[1]!.slice(0, 5), ["issue", "comment", "7", "--repo", REPO]);
  assertEquals(w[1]![5], "--body");
  assertStringIncludes(w[1]![6]!, "by the milestone scan");
  assertStringIncludes(w[1]![6]!, "Issue #5971");
  assertStringIncludes(
    f.infos.join("\n"),
    `Detached #7 from milestone '${MILESTONE}' in ${REPO}: every acceptance criterion verifies deployed code, so the milestone completes without it (Issue #5971)`,
  );
});

Deno.test("detach 5971 - mixed, code-only and consequential-gate issues are left alone", async () => {
  const f = fake([
    { number: 1, body: MIXED_BODY, milestone: MILESTONE },
    { number: 2, body: CODE_ONLY_BODY, milestone: MILESTONE },
    { number: 3, body: GATE_BODY, milestone: MILESTONE },
  ]);
  assertEquals(await run(f), []);
  assertEquals(writes(f), []);
  assertEquals(
    f.calls.length,
    1,
    "no per-milestone listing without candidates",
  );
});

Deno.test("detach 5971 - evidence issue outside open milestones or without one is untouched", async () => {
  const f = fake([
    { number: 1, body: EVIDENCE_BODY, milestone: "Other" },
    { number: 2, body: EVIDENCE_BODY, milestone: null },
  ]);
  assertEquals(await run(f), []);
  assertEquals(writes(f), []);
});

Deno.test("detach 5971 - issue no longer in the milestone listing is skipped", async () => {
  const f = fake(
    [{ number: 7, body: EVIDENCE_BODY, milestone: MILESTONE }],
    { listing: () => [] },
  );
  assertEquals(await run(f), []);
  assertEquals(writes(f), []);
  assertStringIncludes(f.infos.join("\n"), "is no longer in milestone");
});

Deno.test("detach 5971 - a listing failure detaches nothing and names the cause", async () => {
  const f = fake(
    [{ number: 7, body: EVIDENCE_BODY, milestone: MILESTONE }],
    { listingThrows: "rate limit exceeded" },
  );
  assertEquals(await run(f), []);
  assertEquals(writes(f), []);
  assertEquals(f.warnings.length, 1);
  assertStringIncludes(f.warnings[0]!, MILESTONE);
  assertStringIncludes(f.warnings[0]!, "rate limit exceeded");
});

Deno.test("detach 5971 - a removal failure posts no comment and is not returned", async () => {
  const f = fake(
    [{ number: 7, body: EVIDENCE_BODY, milestone: MILESTONE }],
    { editThrows: "HTTP 502 from edit" },
  );
  assertEquals(await run(f), []);
  assertEquals(writes(f).map((c) => c[1]), ["edit"]);
  assertEquals(f.warnings.length, 1);
  assertStringIncludes(f.warnings[0]!, "HTTP 502 from edit");
});

Deno.test("detach 5971 - a comment failure after removal still counts as detached", async () => {
  const f = fake(
    [{ number: 7, body: EVIDENCE_BODY, milestone: MILESTONE }],
    { commentThrows: "HTTP 403 from comment" },
  );
  assertEquals(await run(f), [7]);
  assertEquals(writes(f).map((c) => c[1]), ["edit", "comment"]);
  assertEquals(f.warnings.length, 1);
  assertStringIncludes(f.warnings[0]!, "HTTP 403 from comment");
  assertStringIncludes(f.warnings[0]!, "is already out of milestone");
});

Deno.test("detach 5971 - milestone completion scan detaches the evidence issue only", async () => {
  const cacheDir = await Deno.makeTempDir({ prefix: "evidence-detach-" });
  try {
    const rows: Row[] = [
      { number: 10, body: EVIDENCE_BODY, milestone: "v1.0" },
      { number: 11, body: CODE_ONLY_BODY, milestone: "v1.0" },
    ];
    const inner = fake(rows);
    const gh = (args: string[]): Promise<string> => {
      const key = args.join(" ");
      if (/api repos\/[^ ]+\/milestones\/\d+$/.test(key)) {
        return Promise.resolve(JSON.stringify({ open_issues: 1 }));
      }
      if (key.includes("api") && /\/milestones(\?|$)/.test(key)) {
        return Promise.resolve(
          JSON.stringify([{ title: "v1.0", number: 1, open_issues: 2 }]),
        );
      }
      if (key.includes("api repos/") && key.includes(".default_branch")) {
        return Promise.resolve("main");
      }
      return inner.gh(args);
    };
    const result = await checkAndHandleMilestoneCompletions({
      refusedLabels: ["needs-human"],
      repos: ["owner/repo"],
      ghCommandFn: gh,
      log: () => {},
      cache: new IssueCache(cacheDir),
      authorOptions: { fleetAuthors: ["bot"] },
    });
    assertEquals(result.ok, true);
    const edits = inner.calls.filter((c) =>
      c[0] === "issue" && c[1] === "edit"
    );
    assertEquals(edits.length, 1);
    assert(edits[0]!.includes("10"));
    assert(edits[0]!.includes("--remove-milestone"));
  } finally {
    await Deno.remove(cacheDir, { recursive: true });
  }
});
