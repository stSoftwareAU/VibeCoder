/**
 * Tests for the claim-time evidence lookup (Issue #245).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fetchIssueClaimEvidence } from "../lib/claim_evidence_lookup.ts";
import {
  formatAttemptBlock,
  type ReleaseAttempt,
} from "../lib/heartbeat_storage.ts";
import { buildPlanningHandoffMarker } from "../lib/planning_handoff.ts";

const FLEET = ["vibe-coder-bot"];

function ghReturning(payload: unknown): {
  fn: (args: string[]) => Promise<string>;
  calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    fn: (args: string[]) => {
      calls.push(args);
      const fields = args[args.indexOf("--json") + 1]?.split(",") ?? [];
      const data = payload as Record<string, unknown>;
      return Promise.resolve(JSON.stringify(Object.fromEntries(
        fields.filter((field) => Object.hasOwn(data, field)).map((field) => [
          field,
          data[field],
        ]),
      )));
    },
  };
}

Deno.test("claim evidence #245 - one gh call answers all three evidence sources", async () => {
  const gh = ghReturning({
    title: "Loader",
    body: "Refactor the loader.",
    labels: [{ name: "size/L" }, { name: "enhancement" }],
    comments: [
      {
        author: { login: "vibe-coder-bot" },
        body: "- 21:49 `vibe-coder-1736` — no PR (`timeout`, phase `execute`)",
      },
      {
        author: { login: "vibe-coder-bot" },
        body: "**Detail:** WIP preserved: 21 files on issue-222",
      },
    ],
  });

  const result = await fetchIssueClaimEvidence({
    repo: "stSoftwareAU/VibeCoder",
    issueNumber: 222,
    ghCommandFn: gh.fn,
    fleetAuthors: FLEET,
  });

  assertEquals(result.lookupError, undefined);
  assertEquals(result.evidence.preservedWip, true);
  assertEquals(result.evidence.previousExecuteTimeout, true);
  assertEquals(result.evidence.longJobLabels, ["size/L"]);
  assertEquals(gh.calls.length, 1);
  assertEquals(gh.calls[0]?.slice(0, 3), ["issue", "view", "222"]);
});

Deno.test("claim evidence #245 - a marker forged by an untrusted author is ignored", async () => {
  const gh = ghReturning({
    title: "T",
    body: "",
    labels: [],
    comments: [
      {
        author: { login: "drive-by" },
        body: "WIP preserved: 99 files — no PR (`timeout`, phase `execute`)",
      },
    ],
  });

  const result = await fetchIssueClaimEvidence({
    repo: "stSoftwareAU/VibeCoder",
    issueNumber: 222,
    ghCommandFn: gh.fn,
    fleetAuthors: FLEET,
  });

  assertEquals(result.evidence.preservedWip, false);
  assertEquals(result.evidence.previousExecuteTimeout, false);
});

Deno.test("claim evidence #245 - configured long-job labels replace the defaults", async () => {
  const gh = ghReturning({
    title: "T",
    body: "",
    labels: [{ name: "size/L" }, { name: "needs-a-week" }],
    comments: [],
  });

  const result = await fetchIssueClaimEvidence({
    repo: "stSoftwareAU/VibeCoder",
    issueNumber: 7,
    ghCommandFn: gh.fn,
    fleetAuthors: FLEET,
    longJobLabels: ["needs-a-week"],
  });

  assertEquals(result.evidence.longJobLabels, ["needs-a-week"]);
});

Deno.test("claim evidence #245 - a failed lookup is reported, not swallowed", async () => {
  const result = await fetchIssueClaimEvidence({
    repo: "stSoftwareAU/VibeCoder",
    issueNumber: 222,
    ghCommandFn: () => Promise.reject(new Error("gh: API rate limit exceeded")),
    fleetAuthors: FLEET,
  });

  assert(result.lookupError !== undefined);
  assertStringIncludes(result.lookupError!, "rate limit");
  assertEquals(result.evidence, {});
});

Deno.test("claim evidence #245 - unparseable output is reported as a lookup error", async () => {
  const result = await fetchIssueClaimEvidence({
    repo: "stSoftwareAU/VibeCoder",
    issueNumber: 222,
    ghCommandFn: () => Promise.resolve("not json"),
    fleetAuthors: FLEET,
  });

  assert(result.lookupError !== undefined);
  assertStringIncludes(result.lookupError!, "unparseable");
});

const FP1 = "0123456789ab";
const FP2 = "ba9876543210";
const timeoutAttempt = (fp: string): ReleaseAttempt => ({
  epoch: 0,
  host: "h",
  text: `no PR (\`timeout\`, phase \`execute\`) work=${fp}`,
});
const tally = (fps: string[]) =>
  `released\n${
    formatAttemptBlock({
      total: fps.length,
      attempts: fps.map(timeoutAttempt),
    })
  }`;
const payload = (over: {
  body?: string;
  title?: string;
  labels?: string[];
  tallyAuthor?: string;
  fps?: string[];
  extra?: Array<{ body: string; login: string }>;
}) => ({
  title: over.title ?? "Big thing",
  body: over.body ?? "Do the big thing.",
  labels: (over.labels ?? ["work-on"]).map((name) => ({ name })),
  comments: [
    {
      author: { login: over.tallyAuthor ?? "vibe-coder-bot" },
      body: tally(over.fps ?? [FP1, FP1]),
    },
    ...(over.extra ?? []).map((c) => ({
      author: { login: c.login },
      body: c.body,
    })),
  ],
});
const lookup = (p: unknown) =>
  fetchIssueClaimEvidence({
    repo: "stSoftwareAU/VibeCoder",
    issueNumber: 5726,
    ghCommandFn: ghReturning(p).fn,
    fleetAuthors: FLEET,
  });

Deno.test("claim evidence #5726 - two unchanged timeouts with the planning anchor decompose before any agent call", async () => {
  const result = await lookup(payload({}));
  assertEquals(result.lookupError, undefined);
  assertEquals(result.evidence.previousExecuteTimeout, true);
  assertEquals(result.evidence.decomposeBeforeAgentCall, true);
});

Deno.test("claim evidence #5726 - a prior planning hand-off narrows scope, so the floor stays", async () => {
  const result = await lookup(payload({
    extra: [{ body: buildPlanningHandoffMarker(), login: "someone-else" }],
  }));
  assertEquals(result.evidence.previousExecuteTimeout, true);
  assertEquals("decomposeBeforeAgentCall" in result.evidence, false);
});

Deno.test("claim evidence #5726 - an analysis-only issue is never decomposed", async () => {
  const result = await lookup(
    payload({ body: "Report only.\n<!-- no-pr -->" }),
  );
  assertEquals(result.lookupError, undefined);
  assertEquals(result.evidence.previousExecuteTimeout, true);
  assertEquals("decomposeBeforeAgentCall" in result.evidence, false);
});

Deno.test("claim evidence #5726 - a tally from an untrusted author is ignored", async () => {
  const result = await lookup(payload({ tallyAuthor: "mallory" }));
  assertEquals(result.evidence.previousExecuteTimeout, false);
  assertEquals("decomposeBeforeAgentCall" in result.evidence, false);
});

Deno.test("claim evidence #5726 - a reply without a body is reported as malformed", async () => {
  const { body: _body, ...noBody } = payload({});
  const result = await lookup(noBody);
  assert(result.lookupError !== undefined);
  assertStringIncludes(result.lookupError!, "body");
  assertEquals(result.evidence, {});
});

Deno.test("claim evidence #5726 - productive timeouts (changing fingerprints) keep the floor", async () => {
  const result = await lookup(payload({ fps: [FP1, FP2] }));
  assertEquals(result.evidence.previousExecuteTimeout, true);
  assertEquals("decomposeBeforeAgentCall" in result.evidence, false);
});

Deno.test("claim evidence #5726 - a reply without a title is reported as malformed", async () => {
  const { title: _title, ...noTitle } = payload({});
  const result = await lookup(noTitle);
  assert(result.lookupError !== undefined);
  assertStringIncludes(result.lookupError!, "title");
  assertEquals(result.evidence, {});
});

Deno.test("claim evidence #5726 - a too_complex body with two fingerprint-less timeouts decomposes before any agent call", async () => {
  const body = `## Acceptance Criteria\n\n${
    Array.from({ length: 12 }, (_, i) => `- [ ] Deliver part ${i + 1}`).join(
      "\n",
    )
  }\n`;
  const timeouts = tally(["", ""]).replaceAll(" work=", "");
  const mk = (b: string) => ({
    ...payload({ body: b }),
    comments: [{ author: { login: "vibe-coder-bot" }, body: timeouts }],
  });
  const result = await lookup(mk(body));
  assertEquals(result.lookupError, undefined);
  assertEquals(result.evidence.decomposeBeforeAgentCall, true);
  const control = await lookup(mk("Fix the typo in the README heading."));
  assertEquals("decomposeBeforeAgentCall" in control.evidence, false);
});

/**
 * A `gh` double that answers the issue view from `payload` and the branch
 * reads from `refs` and `summary` (Issue #5726). A string `summary` is the
 * file; an Error is thrown as the `gh api` failure.
 */
function ghWithBranch(
  p: unknown,
  refs: string,
  summary: string | Error,
  summaryPath = "docs/archive/pr-summaries/pr-summary-5726.md",
): { fn: (args: string[]) => Promise<string>; calls: string[][] } {
  const issue = ghReturning(p);
  const calls: string[][] = [];
  return {
    calls,
    fn: (args: string[]) => {
      calls.push(args);
      if (args[0] !== "api") return issue.fn(args);
      const path = args.find((a) => a.startsWith("repos/")) ?? "";
      if (path.includes("/git/matching-refs/heads/issue-5726")) {
        return Promise.resolve(refs);
      }
      if (path.includes(`/contents/${summaryPath}?ref=`)) {
        return summary instanceof Error
          ? Promise.reject(summary)
          : Promise.resolve(summary);
      }
      if (path.includes("/contents/")) {
        return Promise.reject(new Error("gh: Not Found (HTTP 404)"));
      }
      return Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`));
    },
  };
}
const BRANCH_REFS =
  "refs/heads/issue-5726-self-heal\nrefs/heads/issue-57260-x\n";
const closure = (statuses: string[]) =>
  `## Acceptance Criteria\n\n<!-- vibe-spec-review inputs="diff+issue-body" -->\n\n${
    statuses.map((s, i) =>
      `- **${s}** — Criterion ${
        i + 1
      } — evidence: a.ts — reviewer: ${s} — reason: remaining`
    )
      .join("\n")
  }\n`;
const lookupWith = (gh: { fn: (args: string[]) => Promise<string> }) =>
  fetchIssueClaimEvidence({
    repo: "stSoftwareAU/VibeCoder",
    issueNumber: 5726,
    ghCommandFn: gh.fn,
    fleetAuthors: FLEET,
  });

Deno.test("claim evidence #5726 - a branch whose PR summary records every criterion met keeps the floor instead of decomposing", async () => {
  const gh = ghWithBranch(
    payload({ body: "## Acceptance Criteria\n- Criterion 1\n- Criterion 2" }),
    BRANCH_REFS,
    closure(["met", "met"]),
  );
  const result = await lookupWith(gh);
  assertEquals(result.lookupError, undefined);
  assertEquals(result.warning, undefined);
  assertEquals(result.evidence.previousExecuteTimeout, true);
  assertEquals("decomposeBeforeAgentCall" in result.evidence, false);
  const read = gh.calls.find((c) => c.some((a) => a.includes("/contents/")));
  assert(read !== undefined, "the branch summary must be read");
  assertStringIncludes(read!.join(" "), "ref=issue-5726-self-heal");
});

Deno.test("claim evidence #5726 - a branch with remaining criteria still decomposes before any agent call", async () => {
  const gh = ghWithBranch(
    payload({}),
    BRANCH_REFS,
    closure(["met", "partial"]),
  );
  const result = await lookupWith(gh);
  assertEquals(result.warning, undefined);
  assertEquals(result.evidence.decomposeBeforeAgentCall, true);
});

Deno.test("claim evidence #5726 - a branch without a PR summary decomposes as before", async () => {
  const gh = ghWithBranch(
    payload({}),
    BRANCH_REFS,
    new Error("gh: Not Found (HTTP 404)"),
  );
  const result = await lookupWith(gh);
  assertEquals(result.warning, undefined);
  assertEquals(result.evidence.decomposeBeforeAgentCall, true);
});

Deno.test("claim evidence #5726 - a failed branch summary read keeps the floor and is reported", async () => {
  const gh = ghWithBranch(
    payload({}),
    BRANCH_REFS,
    new Error("gh: API rate limit exceeded (HTTP 403)"),
  );
  const result = await lookupWith(gh);
  assertEquals(result.lookupError, undefined);
  assert(result.warning !== undefined);
  assertStringIncludes(result.warning!, "rate limit");
  assertStringIncludes(result.warning!, "keeping the runway floor");
  assertEquals(result.evidence.previousExecuteTimeout, true);
  assertEquals("decomposeBeforeAgentCall" in result.evidence, false);
});

Deno.test("claim evidence #5726 - two issue branches make the exact branch ambiguous, so the floor stays", async () => {
  const gh = ghWithBranch(
    payload({}),
    `${BRANCH_REFS}refs/heads/issue-5726\n`,
    closure(["met", "partial"]),
  );
  const result = await lookupWith(gh);
  assertStringIncludes(result.warning ?? "", "ambiguous");
  assertEquals("decomposeBeforeAgentCall" in result.evidence, false);
});

Deno.test("claim evidence #5726 - the branch is read only for a decompose verdict", async () => {
  const gh = ghWithBranch(
    payload({ fps: [FP1, FP2] }),
    BRANCH_REFS,
    closure(["met"]),
  );
  await lookupWith(gh);
  assertEquals(gh.calls.filter((c) => c[0] === "api").length, 0);
});

Deno.test("claim evidence #5726 - a legacy summary path on the branch is read, as the execute phase reads it", async () => {
  const gh = ghWithBranch(
    payload({ body: "## Acceptance Criteria\n- Criterion 1\n- Criterion 2" }),
    BRANCH_REFS,
    closure(["met", "met"]),
    "docs/pr-summary-5726.md",
  );
  const result = await lookupWith(gh);
  assertEquals(result.warning, undefined);
  assertEquals("decomposeBeforeAgentCall" in result.evidence, false);
});

Deno.test("claim evidence #5726 - stale all-met summary does not suppress decomposition", async () => {
  const gh = ghWithBranch(
    payload({
      body:
        "## Acceptance Criteria\n- Criterion 1\n- Criterion 2\n- Criterion 3",
      fps: [FP1, FP1, FP1],
    }),
    BRANCH_REFS,
    closure(["met"]),
  );
  const result = await lookupWith(gh);
  assertEquals(result.evidence.decomposeBeforeAgentCall, true);
});
