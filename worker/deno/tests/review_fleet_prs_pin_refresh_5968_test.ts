/**
 * A dependency-pin refresh needs no governing issue (Issue #5968): the policy
 * is driven through `assessTestChanges` with a fake `gh`, on a PR that links no
 * issue by default; linked-issue controls check the quote requirement.
 */

import { assert, assertEquals } from "@std/assert";
import {
  assessTestChanges,
  effectiveTestPolicy,
} from "../../../.claude/skills/review-fleet-prs/scripts/test_change_policy.ts";
import { movedPins } from "../../../.claude/skills/review-fleet-prs/scripts/pin_refresh.ts";

const HEAD = "a".repeat(40);
const MERGE_BASE = "b".repeat(40);
const OLD = "1".repeat(39) + "a";
const NEW = "2".repeat(39) + "b";
const TEST = "tests/pin_test.ts";
const PROD = ".github/workflows/ci.yml";

const testFile = (sha: string, version: string, extra = "") =>
  `Deno.test("the action is pinned", () => {
  assertEquals(pinOf("checkout"), "${sha}"); // ${version}
  assertEquals(pins.length, 4);${extra}
});
`;
const prodFile = (sha: string, version: string) =>
  `      - uses: actions/checkout@${sha} # ${version}\n`;

interface Case {
  testBase?: string;
  testHead?: string;
  prodBase?: string;
  prodHead?: string;
  linked?: boolean | "trusted";
  prodFails?: boolean;
  note?: Record<string, unknown>;
}

function assess(c: Case = {}) {
  const at: Record<string, string | undefined> = {
    [`${MERGE_BASE}:${TEST}`]: c.testBase ?? testFile(OLD, "v4.2.1"),
    [`${HEAD}:${TEST}`]: c.testHead ?? testFile(NEW, "v4.2.2"),
    [`${MERGE_BASE}:${PROD}`]: c.prodBase ?? prodFile(OLD, "v4.2.1"),
    [`${HEAD}:${PROD}`]: c.prodHead ?? prodFile(NEW, "v4.2.2"),
  };
  const runGh = (args: string[]): Promise<string> => {
    const endpoint = args[1] ?? "";
    if (args[0] === "pr") {
      return Promise.resolve(JSON.stringify({
        closingIssuesReferences: c.linked
          ? [{
            number: 9,
            repository: { name: "widgets", owner: { login: "acme" } },
          }]
          : [],
        headRefName: "dependabot/checkout",
        body: "Bumps checkout.",
      }));
    }
    // The repo's collaborators (Issue #6516): nleck holds write access.
    if (
      args[1] === "--paginate" && (args[2] ?? "").includes("/collaborators")
    ) {
      return Promise.resolve(JSON.stringify([{
        login: "nleck",
        permissions: { admin: false, maintain: false, push: true },
      }]));
    }
    if (endpoint === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            issue: {
              userContentEdits: { totalCount: 0, nodes: [] },
              timelineItems: { totalCount: 0, nodes: [] },
            },
          },
        },
      }));
    }
    if (endpoint.includes("/timeline")) return Promise.resolve("[]");
    if (endpoint.endsWith("/issues/9")) {
      return Promise.resolve(JSON.stringify({
        title: "Bump",
        body: "Bump it.",
        state: "open",
        user: { login: c.linked === "trusted" ? "nleck" : "stranger" },
        author_association: "NONE",
      }));
    }
    if (endpoint.includes("/compare/")) {
      return Promise.resolve(JSON.stringify({
        merge_base: MERGE_BASE,
        files: [TEST, PROD].map((filename) => ({
          filename,
          status: "modified",
        })),
      }));
    }
    const file = /\/contents\/(.+)\?ref=(.+)$/.exec(endpoint);
    if (file) {
      const path = decodeURIComponent(file[1]!);
      if (c.prodFails && path === PROD) {
        return Promise.reject(new Error("gh: HTTP 502"));
      }
      const text = at[`${file[2]}:${path}`];
      if (text !== undefined) {
        return Promise.resolve(
          JSON.stringify({ encoding: "base64", content: btoa(text) }),
        );
      }
    }
    return Promise.reject(new Error("gh: Not Found (HTTP 404)"));
  };
  return assessTestChanges(
    {
      repo: "acme/widgets",
      number: 42,
      headSha: HEAD,
      kind: "dependabot",
      testChanges: { removed: [], edited: [TEST] },
      baseRef: "main",
    },
    {
      testChanges: "meaningful",
      testChangeNotes: [{
        file: TEST,
        line: 2,
        change: "expects the new checkout revision",
        kind: "expected-value",
        verdict: "justified",
        obsolete: "The old checkout revision.",
        remaining: "The action is still pinned to one exact revision.",
        coverage: [{
          role: "existing",
          path: TEST,
          name: "the action is pinned",
        }],
        failsWithoutChange: "fails with the old revision in the workflow",
        verification: "the new commit is upstream tag v4.2.2, 9 days old",
        ...c.note,
      }],
    },
    effectiveTestPolicy({}),
    runGh,
  );
}

Deno.test("pin refresh: a digest and its version moved as the production file moved needs no issue (Issue #5968)", async () => {
  const r = await assess();
  assertEquals(r.findings, []);
  assertEquals(r.approved.map((a) => a.requirement), [
    `dependency pin refresh, the same change as \`${PROD}\``,
  ]);
});

Deno.test("pin refresh: any other edit still needs the issue and its quote (Issue #5968)", async () => {
  const cases: Record<string, Case> = {
    "another expected value also changed": {
      testHead: testFile(NEW, "v4.2.2").replace("length, 4", "length, 3"),
    },
    "an assertion was dropped": {
      testBase: testFile(OLD, "v4.2.1", "\n  assert(signed);"),
    },
    "the production file did not move": {
      prodHead: prodFile(OLD, "v4.2.1"),
    },
    "production moved to a different revision": {
      prodHead: prodFile("3".repeat(40), "v4.2.2"),
    },
    "production still holds the old revision too": {
      prodHead: prodFile(NEW, "v4.2.2") + prodFile(OLD, "v4.2.1"),
    },
    "the new revision is a branch, not an immutable id": {
      testHead: testFile("main", "v4.2.2"),
      prodHead: prodFile("main", "v4.2.2"),
    },
    "only a version moved": {
      testHead: testFile(OLD, "v4.2.2"),
      prodHead: prodFile(OLD, "v4.2.2"),
    },
  };
  for (const [label, c] of Object.entries(cases)) {
    const r = await assess(c);
    assertEquals(r.approved, [], label);
    assertEquals(r.findings.map((f) => f.problem), [
      'no usable governing issue: link the issue this change serves with "Closes #N", or with "Part of #N" on a line with no other text',
    ], label);
    const linked = await assess({ ...c, linked: "trusted" });
    assertEquals(linked.approved, [], label);
    assertEquals(linked.findings.map((f) => f.problem), [
      "expected-value change needs a requirement quote: quote the linked issue text that requires the new value verbatim",
    ], label);
    const quoted = await assess({
      ...c,
      linked: "trusted",
      note: { requirementQuote: "Bump it." },
    });
    assertEquals(quoted.findings, [], label);
    assertEquals(quoted.approved.length, 1, label);
  }
});

Deno.test("pin refresh: the review's other evidence is still required (Issue #5968)", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ verification: undefined }, "is not proof"],
    [{ failsWithoutChange: undefined }, "is not shown to fail"],
    [{ coverage: [] }, "no coverage"],
    [{ verdict: "unjustified" }, "the verdict is unjustified"],
    [{ kind: "weakened-assertion" }, "is never accepted"],
    [{ kind: "other" }, "no usable governing issue"],
  ];
  for (const [note, fragment] of cases) {
    const r = await assess({ note });
    assertEquals(r.approved, [], fragment);
    assertEquals(r.findings.length, 1, JSON.stringify(r.findings));
    assert(r.findings[0]!.problem.includes(fragment), r.findings[0]!.problem);
  }
});

Deno.test("pin refresh: a linked issue nobody trusted approved still blocks (Issue #5968)", async () => {
  const r = await assess({ linked: true });
  assertEquals(r.approved, []);
  assertEquals(r.findings.length, 1, JSON.stringify(r.findings));
  assert(r.findings[0]!.problem.startsWith("the linked issue #9 was filed by"));
});

Deno.test("pin refresh: a production file that cannot be read is a retry, never an approval (Issue #5968)", async () => {
  const r = await assess({ prodFails: true });
  assertEquals(r.approved, []);
  assertEquals(r.retry, "gh: HTTP 502");
});

Deno.test("movedPins: one old value cannot become two, and a digest keeps its length (Issue #5968)", () => {
  const other = "3".repeat(40);
  assertEquals(movedPins(`${OLD} ${OLD}`, `${NEW} ${NEW}`), [
    { old: OLD, new: NEW },
  ]);
  assertEquals(movedPins(`${OLD} ${OLD}`, `${NEW} ${other}`), undefined);
  assertEquals(movedPins(OLD, "4".repeat(64)), undefined);
  assertEquals(
    movedPins(`${OLD} 10.0.0.1`, `${NEW} 10.0.0.2`),
    undefined,
  );
  assertEquals(movedPins("same", "same"), undefined);
});
