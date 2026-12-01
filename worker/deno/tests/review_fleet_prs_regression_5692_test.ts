/**
 * Regression-protection scan (Issue #5692): a merge, repair or implementation
 * that drops a test declaration or assertion from an edited test file needs a
 * review note, whatever the model called the change; and an expected-value
 * change cannot replace a contract the base branch set after the issue was
 * filed. Real functions, with a fake `gh` that answers by argv.
 */

import { assert, assertEquals } from "@std/assert";
import type { TestChangeNote } from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";
import type { RunGh } from "../../../.claude/skills/review-fleet-prs/scripts/needs_human.ts";
import {
  lostStatements,
  protectedStatements,
  scanRemovedProtection,
  squash,
} from "../../../.claude/skills/review-fleet-prs/scripts/regression_scan.ts";
import {
  type AssessedPr,
  assessTestChanges,
  effectiveTestPolicy,
  type TestChangeAssessment,
} from "../../../.claude/skills/review-fleet-prs/scripts/test_change_policy.ts";

const HEAD = "a".repeat(40);
const MERGE_BASE = "b".repeat(40);
const BASE_COMMIT = "c0ffee1" + "0".repeat(33);
const REQUIRED = "The fee for a standard order is five";

interface Commit {
  sha: string;
  date: string;
  file: string;
  patch?: string;
}

interface Fx {
  head?: Record<string, string>;
  base?: Record<string, string>;
  compareFiles?: {
    filename: string;
    status: string;
    previous_filename?: string;
  }[];
  compareError?: Error;
  issueCreatedAt?: string;
  commits?: Commit[];
}

function answer(args: string[], fx: Fx): string {
  if (args[0] === "pr") {
    return JSON.stringify({
      closingIssuesReferences: [{
        number: 77,
        repository: { name: "widgets", owner: { login: "acme" } },
      }],
      headRefName: "feature/fee",
      body: "Closes #77",
    });
  }
  const endpoint = args[1] ?? "";
  if (/^repos\/acme\/widgets\/issues\/77$/.test(endpoint)) {
    return JSON.stringify({
      title: "Fee",
      body: `Acceptance: ${REQUIRED}.`,
      author_association: "MEMBER",
      user: { login: "nleck" },
      created_at: fx.issueCreatedAt,
    });
  }
  if (endpoint.startsWith("repos/acme/widgets/compare/")) {
    if (fx.compareError) throw fx.compareError;
    return JSON.stringify({
      merge_base: MERGE_BASE,
      files: fx.compareFiles ?? [],
    });
  }
  const file = /^repos\/acme\/widgets\/contents\/(.+)\?ref=(.+)$/.exec(
    endpoint,
  );
  if (file) {
    const path = file[1]!.split("/").map(decodeURIComponent).join("/");
    const ref = decodeURIComponent(file[2]!);
    const text = (ref === MERGE_BASE ? fx.base : fx.head)?.[path];
    if (text === undefined) throw new Error("gh: Not Found (HTTP 404)");
    return JSON.stringify({
      type: "file",
      encoding: "base64",
      content: `${btoa(text)}\n`,
    });
  }
  const list = /^repos\/acme\/widgets\/commits\?(.+)$/.exec(endpoint);
  if (list) {
    const q = new URLSearchParams(list[1]);
    assertEquals(q.get("sha"), MERGE_BASE);
    const since = q.get("since") ?? "";
    const path = q.get("path");
    return JSON.stringify(
      (fx.commits ?? []).filter((c) => c.date >= since && c.file === path)
        .map((c) => ({ sha: c.sha, date: c.date })),
    );
  }
  const one = /^repos\/acme\/widgets\/commits\/([0-9a-f]{40})$/.exec(endpoint);
  if (one) {
    const c = (fx.commits ?? []).find((x) => x.sha === one[1]);
    if (c === undefined) throw new Error("gh: Not Found (HTTP 404)");
    return JSON.stringify([{ filename: c.file, patch: c.patch }]);
  }
  throw new Error(`unexpected gh call: ${args.join(" ")}`);
}

function fakeGh(fx: Fx) {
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

const PR: AssessedPr = {
  repo: "acme/widgets",
  number: 42,
  headSha: HEAD,
  kind: "fleet",
  testChanges: { removed: [], edited: ["tests/fee_test.ts"] },
  baseRef: "main",
};

async function assess(
  fx: Fx,
  opts: {
    testChanges?: "none" | "trivial" | "tightened" | "meaningful";
    notes?: TestChangeNote[];
    pr?: Partial<AssessedPr>;
  } = {},
): Promise<TestChangeAssessment> {
  return await assessTestChanges(
    { ...PR, ...opts.pr },
    {
      testChanges: opts.testChanges ?? "trivial",
      testChangeNotes: opts.notes ?? [],
    },
    effectiveTestPolicy({}),
    fakeGh(fx).runGh,
  );
}

function assertFinding(r: TestChangeAssessment, fragment: string) {
  assert(
    r.findings.some((f) => f.problem.includes(fragment)),
    `no finding containing "${fragment}": ${JSON.stringify(r.findings)}`,
  );
}

const TWO_TESTS = `import { assertEquals } from "@std/assert";
Deno.test("charges the standard fee", () => {
  assertEquals(fee("standard"), 5);
});
Deno.test("charges the express fee", () => {
  assertEquals(fee("express"), 9);
});
`;

const ONE_TEST = `import { assertEquals } from "@std/assert";
Deno.test("charges the standard fee", () => {
  assertEquals(fee("standard"), 5);
});
`;

// ----- the scan, through assessTestChanges -----------------------------------

Deno.test("merge drops a recent base test: trivial review, no note, finding names the declaration", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": TWO_TESTS },
    head: { "tests/fee_test.ts": ONE_TEST },
  });
  assertEquals(r.retry, undefined);
  assertFinding(r, "test protection removed with no review note");
  assertFinding(r, 'Deno.test("charges the express fee"');
  assertEquals(r.findings[0]!.file, "tests/fee_test.ts");
  assertEquals(r.approved, []);
});

Deno.test("control: an unchanged test file produces no finding and is unchecked", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": ONE_TEST },
    head: { "tests/fee_test.ts": ONE_TEST + "// more\n" },
  });
  assertEquals(r.findings, []);
  assertEquals(r.checked, false);
});

Deno.test("same name, weakened assertion: the missing assertion is named", async () => {
  const base = `Deno.test("fee", () => {
  assertEquals(fee("standard"), 5);
  assertEquals(fee("express"), 9);
});
`;
  const head = `Deno.test("fee", () => {
  assertEquals(fee("standard"), 5);
});
`;
  const r = await assess({
    base: { "tests/fee_test.ts": base },
    head: { "tests/fee_test.ts": head },
  });
  assertFinding(r, 'assertEquals(fee("express"), 9);');
  assert(!r.findings[0]!.problem.includes("Deno.test"));
});

Deno.test("repair cannot bypass review: a changed expected value, review 'none', no note", async () => {
  const base = `Deno.test("fee", () => {
  assertEquals(
    fee("standard"),
    5,
  );
});
`;
  const head = `Deno.test("fee", () => {
  assertEquals(
    fee("standard"),
    6,
  );
});
`;
  const r = await assess({
    base: { "tests/fee_test.ts": base },
    head: { "tests/fee_test.ts": head },
  }, { testChanges: "none" });
  assertFinding(r, "test protection removed with no review note");
  assertFinding(r, 'assertEquals( fee("standard"), 5, );');
});

Deno.test("equivalent moved test passes: re-indented and re-wrapped in an added test file", async () => {
  const moved = `Deno.test(
  "charges the express fee", () => {
      assertEquals(
        fee("express"),
        9
      );
});
`;
  const r = await assess({
    base: { "tests/fee_test.ts": TWO_TESTS },
    head: { "tests/fee_test.ts": ONE_TEST, "tests/express_test.ts": moved },
    compareFiles: [
      { filename: "tests/fee_test.ts", status: "modified" },
      { filename: "tests/express_test.ts", status: "added" },
    ],
  });
  assertEquals(r.findings, []);
  assertEquals(r.retry, undefined);
});

const OBSOLETE_BASE = `Deno.test("calls the notifier", () => {
  assertEquals(result, 1);
  assertEquals(spy.calls.length, 2);
});
`;
const OBSOLETE_HEAD = `Deno.test("calls the notifier", () => {
  assertEquals(result, 1);
});
`;

const otherNote = (over: Partial<TestChangeNote> = {}): TestChangeNote => ({
  file: "tests/fee_test.ts",
  line: 3,
  change: "drops the call-count assertion",
  kind: "other",
  verdict: "justified",
  obsolete: "The call count of the spy was a how-assertion about internals.",
  remaining: "The result is still asserted.",
  coverage: [{
    role: "existing",
    path: "tests/notify_test.ts",
    name: "notifier result",
  }],
  requirementQuote: REQUIRED,
  verification: "the result assertion still fails when the notifier breaks",
  ...over,
});

Deno.test("a removed how-assertion with a justified note is approved", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": OBSOLETE_BASE },
    head: {
      "tests/fee_test.ts": OBSOLETE_HEAD,
      "tests/notify_test.ts": 'Deno.test("notifier result", () => {});\n',
    },
    issueCreatedAt: "2026-01-01T00:00:00Z",
  }, { notes: [otherNote()] });
  assertEquals(r.findings, []);
  assertEquals(r.retry, undefined);
  assertEquals(r.approved.length, 1);
  assertEquals(r.approved[0]!.kind, "other");
});

// ----- superseded contracts --------------------------------------------------

const BASE_FEE = `Deno.test("fee is charged", () => {
  assertEquals(fee, 7);
});
`;
const HEAD_FEE = `Deno.test("fee is charged", () => {
  assertEquals(fee, 5);
});
`;
const feeNote = (): TestChangeNote => ({
  file: "tests/fee_test.ts",
  line: 2,
  change: "expects fee 5 instead of 7",
  kind: "expected-value",
  verdict: "justified",
  obsolete: "The old fee of seven.",
  remaining: "Asserts the new fee of five.",
  coverage: [{
    role: "existing",
    path: "tests/fee_test.ts",
    name: "fee is charged",
  }],
  requirementQuote: REQUIRED,
  failsWithoutChange: "fails on the base with a fee of seven",
  verification: "reverted the fee to seven; the test failed",
});
const FEE_COMMIT: Commit = {
  sha: BASE_COMMIT,
  date: "2026-06-01T00:00:00Z",
  file: "tests/fee_test.ts",
  patch:
    '@@ -1,2 +1,2 @@\n Deno.test("fee is charged", () => {\n-  assertEquals(fee, 3);\n+  assertEquals(fee, 7);\n',
};

Deno.test("an old issue changes the expected amount despite a newer base contract", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    commits: [FEE_COMMIT],
  }, { notes: [feeNote()] });
  assertEquals(r.retry, undefined);
  assertFinding(r, "c0ffee1");
  assertFinding(
    r,
    "issue text alone does not authorise replacing a newer contract",
  );
  assertFinding(r, "`assertEquals(fee, 7);`");
  assertEquals(r.approved, []);
});

Deno.test("an authorised contract change passes: the issue is newer than the base change", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-07-01T00:00:00Z",
    commits: [FEE_COMMIT],
  }, { notes: [feeNote()] });
  assertEquals(r.findings, []);
  assertEquals(r.retry, undefined);
  assertEquals(r.approved.length, 1);
});

Deno.test("a missing issue creation time is a finding, not a pass", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    commits: [FEE_COMMIT],
  }, { notes: [feeNote()] });
  assertFinding(r, "superseded-contract check could not run");
  assertEquals(r.approved, []);
});

Deno.test("eleven base changes since the issue fail closed", async () => {
  const commits = Array.from({ length: 11 }, (_, i) => ({
    ...FEE_COMMIT,
    sha: `${i.toString(16).padStart(2, "0")}${"1".repeat(38)}`,
  }));
  const r = await assess({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    commits,
  }, { notes: [feeNote()] });
  assertFinding(r, "too many base changes since the issue to check");
  assertEquals(r.approved, []);
});

// ----- failures --------------------------------------------------------------

Deno.test("compare call fails (not 404): retry, no findings", async () => {
  const r = await assess({
    compareError: new Error("gh: HTTP 502 Bad Gateway"),
  });
  assertEquals(r.checked, true);
  assertEquals(r.findings, []);
  assert(r.retry?.includes("HTTP 502"), String(r.retry));
});

Deno.test("an invalid base ref is reported as not scanned, and the file needs a note", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": TWO_TESTS },
    head: { "tests/fee_test.ts": ONE_TEST },
  }, { pr: { baseRef: "bad ref;" } });
  assertFinding(r, "could not be scanned");
  assertFinding(r, "base branch name is missing or invalid");
});

Deno.test("scan: no edited files means no gh call", async () => {
  const g = fakeGh({});
  const r = await scanRemovedProtection(
    {
      repo: "acme/widgets",
      headSha: HEAD,
      testChanges: { removed: [], edited: [] },
    },
    g.runGh,
  );
  assertEquals(r.lost.size, 0);
  assertEquals(g.calls, []);
});

Deno.test("scan: a file absent at the merge base loses nothing; a renamed file reads its old name", async () => {
  const r = await scanRemovedProtection(
    {
      repo: "acme/widgets",
      headSha: HEAD,
      baseRef: "main",
      testChanges: {
        removed: [],
        edited: ["tests/new_fee_test.ts", "tests/added_test.ts"],
      },
    },
    fakeGh({
      base: { "tests/fee_test.ts": TWO_TESTS },
      head: {
        "tests/new_fee_test.ts": ONE_TEST,
        "tests/added_test.ts": ONE_TEST,
      },
      compareFiles: [{
        filename: "tests/new_fee_test.ts",
        status: "renamed",
        previous_filename: "tests/fee_test.ts",
      }, { filename: "tests/added_test.ts", status: "added" }],
    }).runGh,
  );
  assertEquals(r.mergeBase, MERGE_BASE);
  assertEquals([...r.lost.keys()], ["tests/new_fee_test.ts"]);
  assertEquals(r.lost.get("tests/new_fee_test.ts"), [
    'Deno.test("charges the express fee", () => {',
    'assertEquals(fee("express"), 9);',
  ]);
});

// ----- unit tests ------------------------------------------------------------

Deno.test("protectedStatements: declarations and assertions across languages", () => {
  const text = [
    'Deno.test("a", () => {',
    "  assertEquals(",
    "    x,",
    "    1,",
    "  );",
    "  expect(y).toBe(2);",
    "});",
    "async def test_thing(self):",
    "    assert x == 1",
    "func TestThing(t *testing.T) {",
    "#[tokio::test]",
    "async fn works() {",
    "    assert_eq!(a, b);",
    "}",
    "fn helper() {}",
    "const x = 1;",
  ].join("\n");
  assertEquals(protectedStatements(text), [
    'Deno.test("a", () => {',
    "assertEquals( x, 1, );",
    "expect(y).toBe(2);",
    "async def test_thing(self):",
    "assert x == 1",
    "func TestThing(t *testing.T) {",
    "async fn works() {",
    "assert_eq!(a, b);",
  ]);
});

Deno.test("lostStatements: a reformat is not a loss, a changed value is", () => {
  const base = "assertEquals(\n  fee,\n  5,\n);\n";
  assertEquals(lostStatements(base, ["assertEquals(fee, 5);"]), []);
  assertEquals(lostStatements(base, ["assertEquals(fee, 6);"]), [
    "assertEquals( fee, 5, );",
  ]);
  assertEquals(squash(" a, b\n\tc "), "abc");
});

Deno.test("lostStatements: duplicates are reported once, in order", () => {
  const base =
    "assertEquals(a, 1);\nassertEquals(b, 2);\nassertEquals(a, 1);\n";
  assertEquals(lostStatements(base, [""]), [
    "assertEquals(a, 1);",
    "assertEquals(b, 2);",
  ]);
});

Deno.test("hostile input: protectedStatements stays linear on long lines", () => {
  const long = "assert" + "a".repeat(200_000) + " (".repeat(5000);
  const out = protectedStatements(`${long}\nDeno.test` + " ".repeat(200_000));
  assertEquals(out.length, 1);
  assert(out[0]!.startsWith("assertaaaa"));
  const spaces = "it" + " ".repeat(200_000) + "x";
  assertEquals(protectedStatements(spaces), []);
});

Deno.test("hostile input: squash and lostStatements on long whitespace and comma runs", () => {
  const hostile = " ,".repeat(200_000) + "x";
  assertEquals(squash(hostile), "x");
  assertEquals(lostStatements("assertEquals(a, 1);", [hostile]), [
    "assertEquals(a, 1);",
  ]);
});
