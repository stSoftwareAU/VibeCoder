/**
 * Regression-protection scan (Issue #5692): a merge, repair or implementation
 * that drops a test declaration or assertion from an edited test file needs a
 * review note, whatever the model called the change; and an expected-value
 * change cannot put the value an older issue states over a different one the
 * base branch set later (a figure both changes move is left to the review
 * note, Issue #5786). Real functions, with a fake `gh` that answers by argv.
 */

import { assert, assertEquals } from "@std/assert";
import type { TestChangeNote } from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";
import type { RunGh } from "../../../.claude/skills/review-fleet-prs/scripts/needs_human.ts";
import {
  compareFile,
  lostStatements,
  protectedStatements,
  scanRemovedProtection,
  skipMarkers,
  squash,
} from "../../../.claude/skills/review-fleet-prs/scripts/regression_scan.ts";
import {
  type AssessedPr,
  assessTestChanges,
  citesIssue,
  codeSpan,
  effectiveTestPolicy,
  type TestChangeAssessment,
} from "../../../.claude/skills/review-fleet-prs/scripts/test_change_policy.ts";

const HEAD = "a".repeat(40);
const MERGE_BASE = "b".repeat(40);
const BASE_COMMIT = "c0ffee1" + "0".repeat(33);
const PARENT_COMMIT = "9a9a9a9" + "0".repeat(33);
const REQUIRED = "The fee for a standard order is five";

interface Commit {
  sha: string;
  date: string;
  file: string;
  parent?: string;
  message?: string;
  // The ref whose history lists this commit (default: the merge base).
  ref?: string;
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
  // The governing issue's body; the acceptance line when absent.
  issueBody?: string;
  commits?: Commit[];
  // File texts at a base commit's parent, keyed by the parent sha.
  parentFiles?: Record<string, Record<string, string>>;
  noMergeBase?: boolean;
  // Paths whose contents read at the merge base fails (not a 404).
  baseReadError?: string;
  // A raw reply for the commits list, in place of the generated list.
  commitsReply?: string;
  // Parent shas whose contents read fails (not a 404).
  parentReadError?: string;
  // Commit sha to the files it changed, for a rename lookup.
  commitFiles?: Record<
    string,
    { filename: string; status: string; previous_filename?: string }[]
  >;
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
  // The repo's collaborators (Issue #6516): nleck holds write access.
  if (
    args[0] === "api" && args[1] === "--paginate" &&
    args[2] === "repos/acme/widgets/collaborators?affiliation=all&per_page=100"
  ) {
    return JSON.stringify([{
      login: "nleck",
      permissions: { admin: false, maintain: false, push: true },
    }]);
  }
  const endpoint = args[1] ?? "";
  if (/^repos\/acme\/widgets\/issues\/77$/.test(endpoint)) {
    return JSON.stringify({
      title: "Fee",
      body: fx.issueBody ?? `Acceptance: ${REQUIRED}.`,
      author_association: "MEMBER",
      user: { login: "nleck" },
      created_at: fx.issueCreatedAt,
    });
  }
  if (endpoint.startsWith("repos/acme/widgets/compare/")) {
    if (fx.compareError) throw fx.compareError;
    return JSON.stringify({
      merge_base: fx.noMergeBase ? undefined : MERGE_BASE,
      files: fx.compareFiles ??
        Object.keys(fx.head ?? {}).map((filename) => ({
          filename,
          status: "modified",
        })),
    });
  }
  const file = /^repos\/acme\/widgets\/contents\/(.+)\?ref=(.+)$/.exec(
    endpoint,
  );
  if (file) {
    const path = file[1]!.split("/").map(decodeURIComponent).join("/");
    const ref = decodeURIComponent(file[2]!);
    if (ref === MERGE_BASE && path === fx.baseReadError) {
      throw new Error("gh: HTTP 500 Server Error");
    }
    if (ref === fx.parentReadError) {
      throw new Error("gh: HTTP 503 Unavailable");
    }
    const text =
      (ref === MERGE_BASE ? fx.base : fx.parentFiles?.[ref] ?? fx.head)?.[path];
    if (text === undefined) throw new Error("gh: Not Found (HTTP 404)");
    return JSON.stringify({
      type: "file",
      encoding: "base64",
      content: `${btoa(text)}\n`,
    });
  }
  const detail = /^repos\/acme\/widgets\/commits\/([0-9a-f]{40})$/.exec(
    endpoint,
  );
  if (detail) return JSON.stringify(fx.commitFiles?.[detail[1]!] ?? []);
  const list = /^repos\/acme\/widgets\/commits\?(.+)$/.exec(endpoint);
  if (list) {
    const q = new URLSearchParams(list[1]);
    const since = q.get("since") ?? "";
    const path = q.get("path");
    const sha = q.get("sha");
    if (fx.commitsReply !== undefined && sha === MERGE_BASE) {
      return fx.commitsReply;
    }
    // Newest first, as GitHub lists them.
    return JSON.stringify(
      (fx.commits ?? []).filter((c) =>
        c.date >= since && c.file === path && (c.ref ?? MERGE_BASE) === sha
      )
        .sort((x, y) => y.date.localeCompare(x.date))
        .map((c) => ({
          sha: c.sha,
          date: c.date,
          parent: c.parent,
          message: c.message ?? "",
        })),
    );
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
  assertFinding(r, "changed but the review reported no test change");
  assertFinding(r, 'assertEquals( fee("standard"), 5, );');
  assertEquals(r.approved, []);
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

// A test moved into a shared helper with its values turned into parameters: the
// moved text differs, so the scan cannot credit the helper (Issue #6145).
const HELPER = "tests/support/fee_checks.ts";
const PARAMETERISED_MOVE: Fx = {
  base: { "tests/fee_test.ts": TWO_TESTS },
  head: {
    "tests/fee_test.ts":
      `import { checkFee } from "./support/fee_checks.ts";\n${ONE_TEST}checkFee("express", 9);\n`,
    [HELPER]: `import { assertEquals } from "@std/assert";
export function checkFee(kind: string, expected: number) {
  Deno.test(\`charges the \${kind} fee\`, () => {
    assertEquals(fee(kind), expected);
  });
}
`,
  },
  compareFiles: [
    { filename: "tests/fee_test.ts", status: "modified" },
    { filename: HELPER, status: "added" },
  ],
};

Deno.test("a test moved into a parameterised helper with no note is a finding that says no other file gained the same text (Issue #6145)", async () => {
  const r = await assess(PARAMETERISED_MOVE);
  assertEquals(r.retry, undefined);
  assertEquals(r.findings.length, 1);
  assertFinding(r, "test protection removed with no review note");
  assertFinding(r, "no other changed test file gained the same text");
  assertFinding(r, 'Deno.test("charges the express fee"');
  assertFinding(r, 'assertEquals(fee("express"), 9);');
  assertEquals(r.approved, []);
});

Deno.test("a test moved into a parameterised helper with a replaced note naming the helper is approved (Issue #6145)", async () => {
  const note = (name: string): TestChangeNote => ({
    file: "tests/fee_test.ts",
    line: 5,
    change: "the express fee test now runs through a shared helper",
    kind: "replaced",
    verdict: "justified",
    obsolete: "The inline copy of the express fee test.",
    remaining: "The express fee is still nine.",
    coverage: [{ role: "replacement", path: HELPER, name }],
    failsWithoutChange: true,
    verification: "checkFee fails when the express fee is changed to eight",
  });
  const r = await assess(PARAMETERISED_MOVE, { notes: [note("checkFee")] });
  assertEquals(r.findings, []);
  assertEquals(r.retry, undefined);
  assertEquals(r.approved.length, 1);

  // Control: the note is still verified at the head.
  const wrong = await assess(PARAMETERISED_MOVE, { notes: [note("checkTax")] });
  assertFinding(wrong, "is not in the file at the head");
  assertEquals(wrong.approved, []);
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
  parent: PARENT_COMMIT,
};
const PARENT_FEE = `Deno.test("fee is charged", () => {
  assertEquals(fee, 3);
});
`;
const PARENT_FILES = { [PARENT_COMMIT]: { "tests/fee_test.ts": PARENT_FEE } };

function manyEditedFiles(fx: Fx): { fx: Fx; pr: Partial<AssessedPr> } {
  const padding = Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => [`tests/f${i}_test.ts`, ONE_TEST]),
  );
  const base = { ...padding, ...fx.base };
  const head = { ...padding, ...fx.head };
  return {
    fx: { ...fx, base, head },
    pr: { testChanges: { removed: [], edited: Object.keys(head) } },
  };
}

Deno.test("assessment beyond 30 files: an authorised expected-value note passes", async () => {
  const { fx, pr } = manyEditedFiles({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-07-01T00:00:00Z",
    commits: [FEE_COMMIT],
    parentFiles: PARENT_FILES,
  });
  const r = await assess(fx, {
    pr,
    testChanges: "meaningful",
    notes: [feeNote()],
  });
  assertEquals(r.retry, undefined);
  assertEquals(r.findings, []);
  assertEquals(r.approved.map((n) => n.file), ["tests/fee_test.ts"]);
});

Deno.test("assessment beyond 30 files: genuine protection loss is still reported", async () => {
  const { fx, pr } = manyEditedFiles({
    base: { "tests/fee_test.ts": TWO_TESTS },
    head: { "tests/fee_test.ts": ONE_TEST },
  });
  const r = await assess(fx, { pr });
  assertEquals(r.retry, undefined);
  assertFinding(r, "test protection removed with no review note");
  assertFinding(r, 'Deno.test("charges the express fee"');
  assertEquals(r.findings.map((f) => f.file), ["tests/fee_test.ts"]);
  const control = await assess({ ...fx, head: fx.base }, { pr });
  assertEquals(control.findings, []);
});

Deno.test("assessment beyond 30 files: a superseded expectation remains rejected", async () => {
  const { fx, pr } = manyEditedFiles({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    commits: [FEE_COMMIT],
    parentFiles: PARENT_FILES,
  });
  const r = await assess(fx, { pr, notes: [feeNote()] });
  assertEquals(r.retry, undefined);
  assertFinding(r, "introduced by c0ffee1");
  assertFinding(r, "`assertEquals(fee, 7);`");
  assertEquals(r.approved, []);
  const control = await assess({
    ...fx,
    issueCreatedAt: "2026-07-01T00:00:00Z",
  }, {
    pr,
    notes: [feeNote()],
  });
  assertEquals(control.findings, []);
  assertEquals(control.approved.map((n) => n.file), ["tests/fee_test.ts"]);
});

Deno.test("assessment beyond 30 files: a failed read retries with the actual cause", async () => {
  const { fx, pr } = manyEditedFiles({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    baseReadError: "tests/fee_test.ts",
    issueCreatedAt: "2026-07-01T00:00:00Z",
  });
  const r = await assess(fx, { pr, notes: [feeNote()] });
  assertEquals(r.retry, "gh: HTTP 500 Server Error");
  assertEquals(r.findings, []);
  assertEquals(r.approved, []);
  const control = await assess({ ...fx, baseReadError: undefined }, {
    pr,
    notes: [feeNote()],
  });
  assertEquals(control.retry, undefined);
  assertEquals(control.approved.map((n) => n.file), ["tests/fee_test.ts"]);
});

Deno.test("assessment beyond 30 files: incomplete content is not approved", async () => {
  const { fx, pr } = manyEditedFiles({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-07-01T00:00:00Z",
  });
  // The Contents API's object media type uses encoding:none and empty content
  // for files over 1 MB; directories are arrays. Neither is readable test text.
  const replies = [
    JSON.stringify({ type: "file", encoding: "none", content: "" }),
    JSON.stringify([{ type: "file", name: "nested.ts" }]),
    JSON.stringify({ type: "file", encoding: "base64" }),
    JSON.stringify({ type: "file", encoding: "base64", content: "!invalid!" }),
    "{",
  ];
  for (const ref of [HEAD, MERGE_BASE]) {
    for (const reply of replies) {
      const gh = fakeGh(fx);
      const r = await assessTestChanges(
        { ...PR, ...pr },
        { testChanges: "meaningful", testChangeNotes: [feeNote()] },
        effectiveTestPolicy({}),
        (args) =>
          args[1] === `repos/acme/widgets/contents/tests/fee_test.ts?ref=${ref}`
            ? Promise.resolve(reply)
            : gh.runGh(args),
      );
      assertEquals(r.retry, undefined);
      assertFinding(r, "the superseded-contract check could not run");
      assertFinding(
        r,
        `could not be read as text at the ${
          ref === HEAD ? "head" : "merge base"
        }`,
      );
      assertEquals(r.approved, []);
    }
  }
});

Deno.test("assessment: moves between edited files in separate batches preserve protection", async () => {
  const { fx, pr } = manyEditedFiles({
    base: { "tests/f0_test.ts": TWO_TESTS, "tests/fee_test.ts": ONE_TEST },
    head: { "tests/f0_test.ts": ONE_TEST, "tests/fee_test.ts": TWO_TESTS },
  });
  const r = await assess(fx, { pr });
  assertEquals(r.retry, undefined);
  assertEquals(r.findings, []);
  // Identical assertions already at the destination do not credit a move.
  const control = await assess({
    ...fx,
    base: { ...fx.base, "tests/fee_test.ts": TWO_TESTS },
  }, { pr });
  assertFinding(control, "test protection removed with no review note");
  assertFinding(control, 'Deno.test("charges the express fee"');
});

Deno.test("scan: bounded concurrent requests finish every batch before comparison", async () => {
  const { fx, pr } = manyEditedFiles({
    base: { "tests/fee_test.ts": TWO_TESTS },
    head: { "tests/fee_test.ts": ONE_TEST },
  });
  const gh = fakeGh(fx);
  const firstBatch = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  const r = await scanRemovedProtection({ ...PR, ...pr }, async (args) => {
    if (!args[1]?.includes("/contents/")) return await gh.runGh(args);
    active++;
    peak = Math.max(peak, active);
    if (active === 4) firstBatch.resolve();
    await firstBatch.promise;
    try {
      return await gh.runGh(args);
    } finally {
      active--;
    }
  });
  assertEquals(peak, 4);
  assertEquals(active, 0);
  assertEquals(r.retry, undefined);
  assertEquals(r.notScanned, []);
  assertEquals([...r.files.keys()], ["tests/fee_test.ts"]);
  assertEquals(r.files.get("tests/fee_test.ts")?.removed, [
    'Deno.test("charges the express fee", () => {',
    'assertEquals(fee("express"), 9);',
  ]);
});

Deno.test("an old issue changes the expected amount despite a newer base contract", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    commits: [FEE_COMMIT],
    parentFiles: PARENT_FILES,
  }, { notes: [feeNote()] });
  assertEquals(r.retry, undefined);
  assertFinding(r, "introduced by c0ffee1");
  assertFinding(r, "one of 1 base commits since");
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
    parentFiles: PARENT_FILES,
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
    parentFiles: PARENT_FILES,
  }, { notes: [feeNote()] });
  assertFinding(r, "superseded-contract check could not run");
  assertEquals(r.approved, []);
});

Deno.test("one hundred base changes since the issue fail closed", async () => {
  const commits = Array.from({ length: 100 }, (_, i) => ({
    ...FEE_COMMIT,
    sha: `${i.toString(16).padStart(2, "0")}${"1".repeat(38)}`,
    date: `2026-06-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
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
  assertEquals(r.files.size, 0);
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
  assertEquals([...r.files.keys()], ["tests/new_fee_test.ts"]);
  assertEquals(r.basePaths.get("tests/new_fee_test.ts"), "tests/fee_test.ts");
  assertEquals(r.files.get("tests/new_fee_test.ts")?.lost, [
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

Deno.test("protectedStatements: look-alike calls are not declarations", () => {
  assertEquals(protectedStatements("assert(re.test(x));\nobj.it(1);"), [
    "assert(re.test(x));",
  ]);
  assertEquals(
    protectedStatements('Deno.test("x", () => {\nit("y", () => {'),
    ['Deno.test("x", () => {', 'it("y", () => {'],
  );
});

Deno.test("lostStatements: a reformat is not a loss, a changed value is", () => {
  const base = "assertEquals(\n  fee,\n  5,\n);\n";
  assertEquals(lostStatements(base, ["assertEquals(fee, 5);"]), []);
  assertEquals(lostStatements(base, ["assertEquals(fee, 6);"]), [
    "assertEquals( fee, 5, );",
  ]);
  assertEquals(squash(" a, b\n\tc "), "abc");
});

Deno.test("lostStatements: every base occurrence beyond the head count is lost, in order", () => {
  const base =
    "assertEquals(a, 1);\nassertEquals(b, 2);\nassertEquals(a, 1);\n";
  assertEquals(lostStatements(base, [""]), [
    "assertEquals(a, 1);",
    "assertEquals(b, 2);",
    "assertEquals(a, 1);",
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

// ----- new in the multiset design ---------------------------------------------

Deno.test("a commented-out assertion at the head is lost", async () => {
  const head = `Deno.test("charges the standard fee", () => {
  // assertEquals(fee("standard"), 5);
});
`;
  const r = await assess({
    base: { "tests/fee_test.ts": ONE_TEST },
    head: { "tests/fee_test.ts": head },
  });
  assertFinding(r, 'assertEquals(fee("standard"), 5);');
});

Deno.test("removing one of two identical assertions is lost", () => {
  const base = "assertEquals(a, 1);\nassertEquals(a, 1);\n";
  assertEquals(lostStatements(base, ["assertEquals(a, 1);\n"]), [
    "assertEquals(a, 1);",
  ]);
  assertEquals(lostStatements(base, [base]), []);
});

Deno.test("a declaration wrapped over lines equals the one-line form", () => {
  const wrapped = 'Deno.test(\n  "x",\n  async () => {\n  });';
  assertEquals(
    lostStatements('Deno.test("x", async () => {\n});', [wrapped]),
    [],
  );
});

Deno.test("protectedStatements: new declaration shapes", () => {
  const text = [
    "@Test",
    "public void chargesFee() {",
    '@test "bats case" {',
    "test_shell_case() {",
    "function test_other() {",
    "Describe 'fee' {",
    "  It 'charges' {",
    "    $x | Should -Be 5",
    "# assert(commented)",
    "  }",
  ].join("\n");
  assertEquals(protectedStatements(text), [
    "public void chargesFee() {",
    '@test "bats case" {',
    "test_shell_case() {",
    "function test_other() {",
    "Describe 'fee' {",
    "It 'charges' {",
    "$x | Should -Be 5",
  ]);
});

Deno.test("hostile input: each new declaration and assertion pattern gives its result on a long run", () => {
  const ws = " ".repeat(200_000);
  // BATS_DECLARATION: a long blank run after @test still declares.
  assertEquals(protectedStatements(`@test${ws}x`), ["@test" + ws + "x"]);
  // SHELL_DECLARATION: no "()" after the long name, so no declaration.
  assertEquals(protectedStatements(`${ws}test_${"a".repeat(200_000)}`), []);
  // SHELL_DECLARATION with the function keyword and no "()".
  assertEquals(protectedStatements(`function${ws}test_x${ws}(`), []);
  // PESTER_DECLARATION: no quote after It.
  assertEquals(protectedStatements(`It${ws}`), []);
  // PESTER_SHOULD: no dash after Should.
  assertEquals(protectedStatements(`Should${ws}x`), []);
  // JAVA_METHOD after @Test: no call shape on the long line.
  assertEquals(protectedStatements(`@Test\n${"a ".repeat(100_000)}`), []);
  // SKIP_MARKERS: a long blank run after ignore: with no value is no skip.
  assertEquals(skipMarkers(`ignore:${ws}`), []);
});

Deno.test("re-wrapped base change after the issue is still superseded", async () => {
  const base = `Deno.test("fee is charged", () => {
  assertEquals(
    fee,
    7,
  );
});
`;
  const parent = `Deno.test("fee is charged", () => {
  assertEquals(
    fee,
    3,
  );
});
`;
  const r = await assess({
    base: { "tests/fee_test.ts": base },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    commits: [FEE_COMMIT],
    parentFiles: { [PARENT_COMMIT]: { "tests/fee_test.ts": parent } },
  }, { notes: [feeNote()] });
  assertFinding(r, "issue text alone does not authorise");
  assertEquals(r.approved, []);
});

Deno.test("a statement already present before the oldest post-issue commit is not superseded", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    commits: [FEE_COMMIT],
    parentFiles: { [PARENT_COMMIT]: { "tests/fee_test.ts": BASE_FEE } },
  }, { notes: [feeNote()] });
  assertEquals(r.findings, []);
  assertEquals(r.approved.length, 1);
});

Deno.test("superseded check on a renamed test file uses the base path", async () => {
  const r = await assess({
    base: { "tests/old_fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    compareFiles: [{
      filename: "tests/fee_test.ts",
      status: "renamed",
      previous_filename: "tests/old_fee_test.ts",
    }],
    issueCreatedAt: "2026-01-01T00:00:00Z",
    commits: [{ ...FEE_COMMIT, file: "tests/old_fee_test.ts" }],
    parentFiles: {
      [PARENT_COMMIT]: { "tests/old_fee_test.ts": PARENT_FEE },
    },
  }, { notes: [feeNote()] });
  assertFinding(r, "issue text alone does not authorise");
});

Deno.test("a contents read error at the merge base is a retry", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": TWO_TESTS },
    head: { "tests/fee_test.ts": ONE_TEST },
    baseReadError: "tests/fee_test.ts",
  });
  assert(r.retry?.includes("HTTP 500"), String(r.retry));
});

Deno.test("compare with no merge base is a retry", async () => {
  const r = await assess({ noMergeBase: true });
  assert(r.retry?.includes("no merge base"), String(r.retry));
});

Deno.test("an edited file not in the compare list is reported as not scanned", async () => {
  const r = await assess({
    compareFiles: [],
    base: { "tests/fee_test.ts": TWO_TESTS },
    head: { "tests/fee_test.ts": ONE_TEST },
  });
  assertFinding(r, "could not be scanned");
  assertFinding(r, "not in the compare file list");
});

Deno.test("an expected-value note on an unscannable file is not approved", async () => {
  const r = await assess({
    compareFiles: [],
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-01-01T00:00:00Z",
  }, { testChanges: "meaningful", notes: [feeNote()] });
  assertFinding(r, "the superseded-contract check could not run");
  assertEquals(r.approved, []);
});

Deno.test("scan: a file absent at the head is not scanned; a fixture or helper with nothing recognised loses nothing", async () => {
  const r = await scanRemovedProtection(
    {
      repo: "acme/widgets",
      headSha: HEAD,
      baseRef: "main",
      testChanges: {
        removed: [],
        edited: ["tests/gone_test.ts", "tests/plain_test.ts"],
      },
    },
    fakeGh({
      base: {
        "tests/gone_test.ts": ONE_TEST,
        "tests/plain_test.ts": "x = 1\n",
      },
      head: { "tests/plain_test.ts": "x = 2\n" },
      compareFiles: [
        { filename: "tests/gone_test.ts", status: "modified" },
        { filename: "tests/plain_test.ts", status: "modified" },
      ],
    }).runGh,
  );
  assertEquals(r.notScanned.map((n) => n.reason), ["absent at the head"]);
  assertEquals(r.files.size, 0);
});

Deno.test("lostStatements: another changed file's unchanged identical assertion does not mask a removal", () => {
  const base = "assertEquals(result.ok, true);\nassertEquals(x, 1);";
  const other = "assertEquals(result.ok, true);";
  assertEquals(
    lostStatements(base, ["assertEquals(x, 1);"], [{
      base: other,
      head: other,
    }]),
    ["assertEquals(result.ok, true);"],
  );
  assertEquals(
    lostStatements(base, ["assertEquals(x, 1);"], [{ base: "", head: other }]),
    [],
  );
});

Deno.test("lostStatements: an assertion wrapped in a block comment is lost", () => {
  const base = "assertEquals(result.ok, true);";
  assertEquals(
    lostStatements(base, ["/*\nassertEquals(result.ok, true);\n*/"]),
    [base],
  );
  assertEquals(lostStatements("assert ok", ['"""\nassert ok\n"""']), [
    "assert ok",
  ]);
});

Deno.test("scan: every edited file beyond the old read boundary is compared", async () => {
  const edited = Array.from({ length: 40 }, (_, i) => `tests/f${i}_test.ts`);
  const table = Object.fromEntries(edited.map((f) => [f, ONE_TEST]));
  const r = await scanRemovedProtection(
    {
      repo: "acme/widgets",
      headSha: HEAD,
      baseRef: "main",
      testChanges: { removed: [], edited },
    },
    fakeGh({
      base: Object.fromEntries(edited.map((f) => [f, TWO_TESTS])),
      head: table,
      compareFiles: edited.map((filename) => ({
        filename,
        status: "modified",
      })),
    }).runGh,
  );
  assertEquals(r.retry, undefined);
  assertEquals(r.notScanned, []);
  assertEquals([...r.files.keys()], edited);
  assertEquals(r.files.get("tests/f39_test.ts")?.removed, [
    'Deno.test("charges the express fee", () => {',
    'assertEquals(fee("express"), 9);',
  ]);
});

const supersededFx = (over: Partial<Fx>): Fx => ({
  base: { "tests/fee_test.ts": BASE_FEE },
  head: { "tests/fee_test.ts": HEAD_FEE },
  issueCreatedAt: "2026-01-01T00:00:00Z",
  commits: [FEE_COMMIT],
  parentFiles: PARENT_FILES,
  ...over,
});

Deno.test("superseded check: a commits reply that is not a list is a retry", async () => {
  const r = await assess(supersededFx({ commitsReply: '{"a":1}' }), {
    notes: [feeNote()],
  });
  assert(r.retry?.includes("not a list"), String(r.retry));
});

Deno.test("superseded check: a commit with an invalid sha is a retry", async () => {
  const r = await assess(
    supersededFx({ commits: [{ ...FEE_COMMIT, sha: "nothex" }] }),
    { notes: [feeNote()] },
  );
  assert(r.retry?.includes("invalid sha"), String(r.retry));
});

Deno.test("superseded check: a non-404 error reading the parent file is a retry", async () => {
  const r = await assess(supersededFx({ parentReadError: PARENT_COMMIT }), {
    notes: [feeNote()],
  });
  assert(r.retry?.includes("HTTP 503"), String(r.retry));
});

// ----- review round 2 (PR #5696): literals, credit, classification, cap,
// same-issue commits, renames, skip markers ------------------------------------

Deno.test("look-alike: a /* inside a string or glob is not a comment opener", () => {
  for (
    const line of [
      'const GLOB = "tests/*.ts";',
      'const headers = { Accept: "*/*" };',
      "run ls tests/*.ts",
    ]
  ) {
    const path = line.startsWith("run ")
      ? "tests/fee.bats"
      : "tests/fee_test.ts";
    // A removal after the line is still lost.
    assertEquals(
      lostStatements(
        line + "\n" + TWO_TESTS,
        [line + "\n" + ONE_TEST],
        [],
        path,
      ),
      [
        'Deno.test("charges the express fee", () => {',
        'assertEquals(fee("express"), 9);',
      ],
    );
    // Adding the line above an unchanged test loses nothing.
    assertEquals(
      lostStatements(ONE_TEST, [line + "\n" + ONE_TEST], [], path),
      [],
    );
  }
});

Deno.test("look-alike: a Python triple-quoted fixture hides only its own lines", () => {
  const text =
    'FIXTURE = """\nassert hidden\n"""\ndef test_a(): assert f() == 1\n';
  assertEquals(protectedStatements(text), ["def test_a(): assert f() == 1"]);
  assertEquals(lostStatements(text, ['FIXTURE = """\nassert hidden\n"""\n']), [
    "def test_a(): assert f() == 1",
  ]);
  const inline = 'X = """a""" ; Y = """\nassert hidden\n"""\nassert shown\n';
  assertEquals(protectedStatements(inline), ["assert shown"]);
});

Deno.test("look-alike: a parenthesis inside a string or regex does not swallow later lines", () => {
  const base =
    'assert(s.includes("("));\nconst limit = 1;\nassert(/\\(/.test(s));\nconst other = 2;\n';
  const head =
    'assert(s.includes("("));\nconst limit = 2;\nassert(/\\(/.test(s));\nconst other = 3;\n';
  assertEquals(protectedStatements(base), [
    'assert(s.includes("("));',
    "assert(/\\(/.test(s));",
  ]);
  assertEquals(lostStatements(base, [head]), []);
});

Deno.test("look-alike: assert( inside a string is not an assertion, a trailing comment is not quoted", () => {
  assertEquals(
    protectedStatements('const s = "assert(x)";\nassertEquals(a, 1); // why\n'),
    [
      "assertEquals(a, 1);",
    ],
  );
});

Deno.test("scan: an additions-only modified file's existing identical assertion does not mask a removal", async () => {
  const a =
    'Deno.test("a", () => {\n  assertEquals(result.ok, true);\n  assertEquals(x, 1);\n});\n';
  const aHead = 'Deno.test("a", () => {\n  assertEquals(x, 1);\n});\n';
  const b = 'Deno.test("b", () => {\n  assertEquals(result.ok, true);\n});\n';
  const bHead = b + 'Deno.test("b2", () => {\n  assertEquals(y, 2);\n});\n';
  const r = await scanRemovedProtection(
    {
      repo: "acme/widgets",
      headSha: HEAD,
      baseRef: "main",
      testChanges: { removed: [], edited: ["tests/a_test.ts"] },
    },
    fakeGh({
      base: { "tests/a_test.ts": a, "tests/b_test.ts": b },
      head: { "tests/a_test.ts": aHead, "tests/b_test.ts": bHead },
      compareFiles: [
        { filename: "tests/a_test.ts", status: "modified" },
        { filename: "tests/b_test.ts", status: "modified" },
      ],
    }).runGh,
  );
  assertEquals(r.notScanned, []);
  assertEquals(r.files.get("tests/a_test.ts")?.removed, [
    "assertEquals(result.ok, true);",
  ]);
});

Deno.test("scan: an assertion moved into an additions-only modified file is credited", async () => {
  const a =
    'Deno.test("a", () => {\n  assertEquals(moved, 3);\n  assertEquals(x, 1);\n});\n';
  const aHead = 'Deno.test("a", () => {\n  assertEquals(x, 1);\n});\n';
  const b = 'Deno.test("b", () => {});\n';
  const bHead = 'Deno.test("b", () => {\n  assertEquals(moved, 3);\n});\n';
  const r = await scanRemovedProtection(
    {
      repo: "acme/widgets",
      headSha: HEAD,
      baseRef: "main",
      testChanges: { removed: [], edited: ["tests/a_test.ts"] },
    },
    fakeGh({
      base: { "tests/a_test.ts": a, "tests/b_test.ts": b },
      head: { "tests/a_test.ts": aHead, "tests/b_test.ts": bHead },
      compareFiles: [
        { filename: "tests/a_test.ts", status: "modified" },
        { filename: "tests/b_test.ts", status: "modified" },
      ],
    }).runGh,
  );
  assertEquals(r.files.size, 0);
});

Deno.test("classification: a rename with a trivial review and no note is approved, not sent back", async () => {
  const r = await assess({
    base: {
      "tests/fee_test.ts":
        'Deno.test("total", () => {\n  assertEquals(r.total, 5);\n});\n',
    },
    head: {
      "tests/fee_test.ts":
        'Deno.test("total", () => {\n  assertEquals(result.total, 5);\n});\n',
    },
  }, { testChanges: "trivial" });
  assertEquals(r.findings, []);
  assertEquals(r.retry, undefined);
});

Deno.test("classification: a tightening with a tightened review and no note is approved, not sent back", async () => {
  const r = await assess({
    base: {
      "tests/fee_test.ts":
        'Deno.test("calls", () => {\n  assert(calls.length <= 3);\n});\n',
    },
    head: {
      "tests/fee_test.ts":
        'Deno.test("calls", () => {\n  assertEquals(calls.length, 3);\n});\n',
    },
  }, { testChanges: "tightened" });
  assertEquals(r.findings, []);
});

Deno.test("classification: a removed assertion is a finding whatever the review, quoted with its angle brackets", async () => {
  for (const testChanges of ["trivial", "tightened"] as const) {
    const r = await assess({
      base: {
        "tests/fee_test.ts":
          'Deno.test("calls", () => {\n  assert(calls.length <= 3);\n  assertEquals(x, 1);\n});\n',
      },
      head: {
        "tests/fee_test.ts":
          'Deno.test("calls", () => {\n  assertEquals(x, 1);\n});\n',
      },
    }, { testChanges });
    assertFinding(r, "test protection removed with no review note");
    assertFinding(r, "`assert(calls.length <= 3);`");
  }
});

Deno.test("codeSpan: angle brackets kept, a backtick in the source cannot close the span", () => {
  assertEquals(codeSpan("a <= b"), "`a <= b`");
  assertEquals(codeSpan("x`y"), "``x`y``");
  assertEquals(codeSpan("`t`"), "`` `t` ``");
});

Deno.test("scan: both sides of the former 30-file boundary complete", async () => {
  for (const n of [30, 31]) {
    const edited = Array.from({ length: n }, (_, i) => `tests/f${i}_test.ts`);
    const table = Object.fromEntries(edited.map((f) => [f, ONE_TEST]));
    const r = await scanRemovedProtection(
      {
        repo: "acme/widgets",
        headSha: HEAD,
        baseRef: "main",
        testChanges: { removed: [], edited },
      },
      fakeGh({
        base: Object.fromEntries(edited.map((f) => [f, TWO_TESTS])),
        head: table,
        compareFiles: edited.map((filename) => ({
          filename,
          status: "modified",
        })),
      }).runGh,
    );
    assertEquals(r.notScanned.map((x) => x.file), []);
    assertEquals([...r.files.keys()], edited);
  }
});

Deno.test("scan: a test moved to a late added file is credited after reading edited files", async () => {
  const edited = Array.from({ length: 10 }, (_, i) => `tests/e${i}_test.ts`);
  const added = Array.from({ length: 50 }, (_, i) => `tests/n${i}_test.ts`);
  const table = Object.fromEntries(
    [...edited, ...added].map((f) => [f, ONE_TEST]),
  );
  const r = await scanRemovedProtection(
    {
      repo: "acme/widgets",
      headSha: HEAD,
      baseRef: "main",
      testChanges: { removed: [], edited },
    },
    fakeGh({
      base: {
        ...Object.fromEntries(edited.map((f) => [f, ONE_TEST])),
        [edited[0]!]: TWO_TESTS,
      },
      head: {
        ...table,
        [added.at(-1)!]: TWO_TESTS,
      },
      compareFiles: [
        ...added.map((filename) => ({ filename, status: "added" })),
        ...edited.map((filename) => ({ filename, status: "modified" })),
      ],
    }).runGh,
  );
  assertEquals(r.notScanned, []);
  assertEquals(r.files.size, 0);
});

Deno.test("an unscanned expected-value note asks to repair retrieval, not repeat the note", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    compareFiles: [],
    issueCreatedAt: "2026-07-01T00:00:00Z",
  }, { testChanges: "meaningful", notes: [feeNote()] });
  assertEquals(r.findings.map((f) => ({ problem: f.problem, fix: f.fix })), [{
    problem:
      "the superseded-contract check could not run: not in the compare file list; GitHub lists at most 300 files",
    fix:
      "Retry the review after resolving the reported comparison or file-read problem; the existing test-change note cannot substitute for that check",
  }]);
  assertEquals(r.approved, []);
});

Deno.test("superseded: a base commit that served the same issue is not a newer contract", async () => {
  const r = await assess(
    supersededFx({
      commits: [{ ...FEE_COMMIT, message: "Fee part one (Issue #77) (#80)" }],
    }),
    { notes: [feeNote()] },
  );
  assertEquals(r.findings, []);
  assertEquals(r.approved.length, 1);
});

Deno.test("superseded: a same-issue commit does not hide an older foreign one", async () => {
  const SAME = "d00d" + "1".repeat(36);
  const r = await assess(
    supersededFx({
      commits: [
        {
          ...FEE_COMMIT,
          sha: SAME,
          date: "2026-07-01T00:00:00Z",
          message: "Fee part one (#77)",
          parent: BASE_COMMIT,
        },
        FEE_COMMIT,
      ],
      parentFiles: {
        ...PARENT_FILES,
        [BASE_COMMIT]: { "tests/fee_test.ts": BASE_FEE },
      },
    }),
    { notes: [feeNote()] },
  );
  assertFinding(r, "introduced by c0ffee1");
  assertFinding(r, "one of 1 base commits since that do not cite it");
  assertEquals(r.approved, []);
});

Deno.test("superseded: a same-issue introduction after unrelated history is authorised", async () => {
  const SAME = "d00d" + "2".repeat(36);
  const r = await assess(
    supersededFx({
      commits: [
        {
          ...FEE_COMMIT,
          sha: SAME,
          date: "2026-07-01T00:00:00Z",
          message: "Fee part one (#77)",
          parent: BASE_COMMIT,
        },
        { ...FEE_COMMIT, message: "Reformat imports" },
      ],
      parentFiles: {
        ...PARENT_FILES,
        [BASE_COMMIT]: { "tests/fee_test.ts": PARENT_FEE },
      },
    }),
    { notes: [feeNote()] },
  );
  assertEquals(r.findings, []);
  assertEquals(r.approved.length, 1);
});

Deno.test("citesIssue: the number must end, and a bare #N needs no word before it", () => {
  const issue = { repo: "acme/widgets", number: 77 };
  assert(citesIssue("Fee (Issue #77) (#80)", issue, "acme/widgets"));
  assert(citesIssue("Fee for acme/widgets#77", issue, "other/repo"));
  assert(!citesIssue("Fee (#770)", issue, "acme/widgets"));
  assert(!citesIssue("Fee x#77", issue, "acme/widgets"));
  assert(!citesIssue("Fee (#77)", issue, "other/repo"));
});

Deno.test("superseded: a base rename after the issue is followed to the old path", async () => {
  const RENAME = "e1e1" + "2".repeat(36);
  const r = await assess(
    {
      base: { "tests/fee_test.ts": BASE_FEE },
      head: { "tests/fee_test.ts": HEAD_FEE },
      issueCreatedAt: "2026-01-01T00:00:00Z",
      commits: [{
        sha: RENAME,
        date: "2026-06-01T00:00:00Z",
        file: "tests/fee_test.ts",
        parent: PARENT_COMMIT,
      }],
      // Before the rename the file, holding the same assertion, had its old name.
      parentFiles: { [PARENT_COMMIT]: { "tests/old_fee_test.ts": BASE_FEE } },
      commitFiles: {
        [RENAME]: [{
          filename: "tests/fee_test.ts",
          status: "renamed",
          previous_filename: "tests/old_fee_test.ts",
        }],
      },
    },
    { notes: [feeNote()] },
  );
  assertEquals(r.findings, []);
  assertEquals(r.approved.length, 1);
});

Deno.test("superseded: a foreign change on the old path before the rename is still found", async () => {
  const RENAME = "e1e1" + "2".repeat(36);
  const OLD_PARENT = "f0f0" + "3".repeat(36);
  const r = await assess(
    {
      base: { "tests/fee_test.ts": BASE_FEE },
      head: { "tests/fee_test.ts": HEAD_FEE },
      issueCreatedAt: "2026-01-01T00:00:00Z",
      commits: [
        {
          sha: RENAME,
          date: "2026-06-01T00:00:00Z",
          file: "tests/fee_test.ts",
          parent: PARENT_COMMIT,
        },
        {
          ...FEE_COMMIT,
          date: "2026-03-01T00:00:00Z",
          file: "tests/old_fee_test.ts",
          parent: OLD_PARENT,
          ref: PARENT_COMMIT,
        },
      ],
      parentFiles: {
        [PARENT_COMMIT]: { "tests/old_fee_test.ts": BASE_FEE },
        [OLD_PARENT]: { "tests/old_fee_test.ts": PARENT_FEE },
      },
      commitFiles: {
        [RENAME]: [{
          filename: "tests/fee_test.ts",
          status: "renamed",
          previous_filename: "tests/old_fee_test.ts",
        }],
      },
    },
    { notes: [feeNote()] },
  );
  assertFinding(r, "introduced by c0ffee1");
  assertEquals(r.approved, []);
});

// ----- demonstrated override only (Issue #5786) -----

const RULE = "Orders round to the nearest ten by default";
const ORDERS = "tests/orders_test.ts";
const ORDERS_PARENT = `Deno.test("totals the orders", () => {
  assertEquals(total(orders), 100);
  assertEquals(count(orders), 4);
});
Deno.test("renders the summary", () => {
  assertEquals(render(orders), "Held 4 of 5 orders");
});
`;
const ORDERS_BASE = `Deno.test("totals the orders", () => {
  assertEquals(total(orders), 118);
  assertEquals(count(orders), 6);
});
Deno.test("renders the summary", () => {
  assertEquals(render(orders), "Held 6 of 8 orders");
});
`;
const ORDERS_HEAD = `Deno.test("totals the orders", () => {
  assertEquals(total(orders), 121);
  assertEquals(count(orders), 4);
});
Deno.test("renders the summary", () => {
  assertEquals(render(orders), "Held 4 of 9 orders");
});
`;
const ORDERS_COMMIT: Commit = {
  ...FEE_COMMIT,
  file: ORDERS,
  date: "2026-06-01T00:00:00Z",
  message: "Another rule (#90)",
};
const ORDERS_PARENTS = { [PARENT_COMMIT]: { [ORDERS]: ORDERS_PARENT } };
const ORDERS_PR: Partial<AssessedPr> = {
  testChanges: { removed: [], edited: [ORDERS] },
};
const orderNote = (line: number, name: string): TestChangeNote => ({
  file: ORDERS,
  line,
  change: `expects the figure the head measures in ${name}`,
  kind: "expected-value",
  verdict: "justified",
  obsolete: "The figure an earlier base commit measured.",
  remaining: `Asserts the figure the head measures in ${name}.`,
  coverage: [{ role: "existing", path: ORDERS, name }],
  requirementQuote: RULE,
  failsWithoutChange: "fails on the base with the earlier figure",
  verification: "reverted the figure; the test failed",
});
const SUPERSEDED_FIX_TEXT =
  "Restore the newer expectation and the behaviour it asserts, deliver the rest of the issue, and record that part as missing in the pull request because the later base change conflicts with it. If the value is not the one the issue states but a figure the current rules compute, say in the pull request which rule moves it, so the review quotes that rule";

Deno.test("a figure a later unrelated base commit re-measured is approved when the head moves it again (Issue #5786)", async () => {
  const r = await assess({
    base: { [ORDERS]: ORDERS_BASE },
    head: { [ORDERS]: ORDERS_HEAD },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    issueBody: `Acceptance: ${RULE}.`,
    commits: [ORDERS_COMMIT],
    parentFiles: ORDERS_PARENTS,
  }, {
    pr: ORDERS_PR,
    notes: [
      orderNote(2, "totals the orders"),
      orderNote(6, "renders the summary"),
    ],
  });
  assertEquals(r.retry, undefined);
  assertEquals(r.findings, []);
  assertEquals(r.approved.length, 2);
});

const feeTwice = (v: number) =>
  `Deno.test("fee is charged", () => {
  assertEquals(fee, ${v});
});
Deno.test("quoted fee is charged", () => {
  assertEquals(quote.fee, ${v});
});
`;

Deno.test("two notes on one file report each replaced statement once (Issue #5786)", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": feeTwice(7) },
    head: { "tests/fee_test.ts": feeTwice(5) },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    commits: [FEE_COMMIT],
    parentFiles: { [PARENT_COMMIT]: { "tests/fee_test.ts": feeTwice(3) } },
  }, { notes: [feeNote(), { ...feeNote(), line: 6 }] });
  assertEquals(r.retry, undefined);
  assertEquals(r.findings, [
    {
      file: "tests/fee_test.ts",
      line: 0,
      problem:
        "the test change replaces an expectation the base branch set after acme/widgets#77 was filed (2026-01-01T00:00:00Z), introduced by c0ffee1 (2026-06-01T00:00:00Z), one of 1 base commits since that do not cite it, with the older value that issue states (`assertEquals(fee, 5);`): issue text alone does not authorise replacing a newer contract — `assertEquals(fee, 7);`",
      fix: SUPERSEDED_FIX_TEXT,
    },
    {
      file: "tests/fee_test.ts",
      line: 0,
      problem:
        "the test change replaces an expectation the base branch set after acme/widgets#77 was filed (2026-01-01T00:00:00Z), introduced by c0ffee1 (2026-06-01T00:00:00Z), one of 1 base commits since that do not cite it, with the older value that issue states (`assertEquals(quote.fee, 5);`): issue text alone does not authorise replacing a newer contract — `assertEquals(quote.fee, 7);`",
      fix: SUPERSEDED_FIX_TEXT,
    },
  ]);
  assertEquals(r.approved, []);
});

const feeAndTotal = (fee: number, total: number) =>
  `Deno.test("fee is charged", () => {
  assertEquals(fee, ${fee});
});
Deno.test("totals the orders", () => {
  assertEquals(total(orders), ${total});
});
`;

Deno.test("only the statement given the issue's stated value is reported beside a re-measured figure (Issue #5786)", async () => {
  const r = await assess({
    base: { "tests/fee_test.ts": feeAndTotal(7, 118) },
    head: { "tests/fee_test.ts": feeAndTotal(5, 121) },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    issueBody: `Acceptance: ${REQUIRED}.`,
    commits: [FEE_COMMIT],
    parentFiles: {
      [PARENT_COMMIT]: { "tests/fee_test.ts": feeAndTotal(3, 112) },
    },
  }, { notes: [feeNote()] });
  assertEquals(r.findings.length, 1);
  assert(r.findings[0]!.problem.includes("`assertEquals(fee, 7);`"));
  assert(!r.findings.some((f) => f.problem.includes("total(orders)")));
  assertEquals(r.approved, []);
});

Deno.test("a later base commit that did not change the value is not a newer contract (Issue #5786)", async () => {
  const ORDER_FEE = `Deno.test("fee is charged", () => {
  assertEquals(order.fee, 7);
});
`;
  const WITHOUT_FEE = `Deno.test("fee is charged", () => {
});
`;
  const moved = await assess({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    commits: [FEE_COMMIT],
    parentFiles: { [PARENT_COMMIT]: { "tests/fee_test.ts": ORDER_FEE } },
  }, { notes: [feeNote()] });
  assertEquals(moved.retry, undefined);
  assertEquals(moved.findings, []);
  assertEquals(moved.approved.length, 1);
  const added = await assess({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    commits: [FEE_COMMIT],
    parentFiles: { [PARENT_COMMIT]: { "tests/fee_test.ts": WITHOUT_FEE } },
  }, { notes: [feeNote()] });
  assertEquals(added.retry, undefined);
  assertEquals(added.findings, []);
  assertEquals(added.approved.length, 1);
});

// A file of one-assertion tests, in order.
const feeTests = (...tests: [name: string, assertion: string][]) =>
  tests.map(([name, assertion]) =>
    `Deno.test("${name}", () => {
  ${assertion}
});
`
  ).join("");

const feeOf = (kind: string, fee: number) =>
  `assertEquals(fee("${kind}"), ${fee});`;

// Every head keeps the test name the note's coverage cites.
const FEE_LAYOUTS: {
  layout: string;
  parent: string;
  base: string;
  head: string;
  // The base statement reported and the head statement it was replaced with.
  reported?: [string, string];
}[] = [
  {
    layout: "conflict below a new same-shape test",
    parent: feeTests(["fee is charged", "assertEquals(fee, 3);"]),
    base: feeTests(["fee is charged", "assertEquals(fee, 7);"]),
    head: feeTests(
      ["express fee is charged", "assertEquals(fee, 9);"],
      ["fee is charged", "assertEquals(fee, 5);"],
    ),
    reported: ["assertEquals(fee, 7);", "assertEquals(fee, 5);"],
  },
  {
    layout: "re-measured figure below a new test asserting the stated value",
    parent: feeTests(["fee is charged", "assertEquals(total, 100);"]),
    base: feeTests(["fee is charged", "assertEquals(total, 118);"]),
    head: feeTests(
      ["totals the standard fee", "assertEquals(total, 5);"],
      ["fee is charged", "assertEquals(total, 121);"],
    ),
  },
  {
    layout: "conflict in the first of two tests with the same assertion",
    parent: feeTests(
      ["fee is charged", "assertEquals(fee, 3);"],
      ["fee is shown", "assertEquals(fee, 3);"],
    ),
    base: feeTests(
      ["fee is charged", "assertEquals(fee, 7);"],
      ["fee is shown", "assertEquals(fee, 7);"],
    ),
    head: feeTests(
      ["fee is charged", "assertEquals(fee, 5);"],
      ["fee is shown", "assertEquals(fee, 7);"],
    ),
    reported: ["assertEquals(fee, 7);", "assertEquals(fee, 5);"],
  },
  {
    layout: "conflict in a renamed test below a kept test that gained one",
    parent: feeTests(
      ["express fee is charged", "assert(express);"],
      ["fee is charged", "assertEquals(fee, 3);"],
    ),
    base: feeTests(
      ["express fee is charged", "assert(express);"],
      ["fee is charged", "assertEquals(fee, 7);"],
    ),
    head: feeTests(
      ["express fee is charged", "assert(express);\n  assertEquals(fee, 9);"],
      ["the standard fee is charged", "assertEquals(fee, 5);"],
    ),
    reported: ["assertEquals(fee, 7);", "assertEquals(fee, 5);"],
  },
  {
    layout: "conflict in a test whose declaration was reworded, name kept",
    parent: feeTests(["fee is charged", "assertEquals(fee, 3);"]),
    base: feeTests(["fee is charged", "assertEquals(fee, 7);"]),
    head: feeTests(["express fee is charged", "assertEquals(fee, 9);"]) +
      `Deno.test({
  name: "fee is charged",
  fn: async () => {
    assertEquals(fee, 5);
  },
});
`,
    reported: ["assertEquals(fee, 7);", "assertEquals(fee, 5);"],
  },
  {
    layout: "two stated literals, the later base commit changed the second",
    parent: feeTests([
      "fee is charged",
      "assertEquals(terms(), { fee: 7, cap: 300 });",
    ]),
    base: feeTests([
      "fee is charged",
      "assertEquals(terms(), { fee: 7, cap: 700 });",
    ]),
    head: feeTests([
      "fee is charged",
      "assertEquals(terms(), { fee: 5, cap: 1000 });",
    ]),
    reported: [
      "assertEquals(terms(), { fee: 7, cap: 700 });",
      "assertEquals(terms(), { fee: 5, cap: 1000 });",
    ],
  },
  {
    layout: "two stated literals, the later base commit changed both",
    parent: feeTests([
      "fee is charged",
      "assertEquals(terms(), { fee: 3, cap: 300 });",
    ]),
    base: feeTests([
      "fee is charged",
      "assertEquals(terms(), { fee: 7, cap: 700 });",
    ]),
    head: feeTests([
      "fee is charged",
      "assertEquals(terms(), { fee: 5, cap: 1000 });",
    ]),
    reported: [
      "assertEquals(terms(), { fee: 7, cap: 700 });",
      "assertEquals(terms(), { fee: 5, cap: 1000 });",
    ],
  },
  {
    layout: "conflict beside a same-shape assertion that held the value",
    parent: feeTests([
      "fee is charged",
      `${feeOf("standard", 3)}\n  ${feeOf("express", 7)}`,
    ]),
    base: feeTests([
      "fee is charged",
      `${feeOf("standard", 7)}\n  ${feeOf("express", 9)}`,
    ]),
    head: feeTests([
      "fee is charged",
      `${feeOf("standard", 5)}\n  ${feeOf("express", 9)}`,
    ]),
    reported: [feeOf("standard", 7), feeOf("standard", 5)],
  },
  {
    layout: "one stated literal, the later base commit changed the other",
    parent: feeTests([
      "fee is charged",
      "assertEquals(terms(), { fee: 7, total: 100 });",
    ]),
    base: feeTests([
      "fee is charged",
      "assertEquals(terms(), { fee: 7, total: 118 });",
    ]),
    head: feeTests([
      "fee is charged",
      "assertEquals(terms(), { fee: 5, total: 121 });",
    ]),
  },
];

for (const { layout, parent, base, head, reported } of FEE_LAYOUTS) {
  Deno.test(`a replaced statement is judged against its own test and every stated literal: ${layout} (Issue #5786)`, async () => {
    const quote = "The fee is 5 and the cap is 1000";
    const file = "tests/fee_test.ts";
    const r = await assess({
      base: { [file]: base },
      head: { [file]: head },
      issueCreatedAt: "2026-01-01T00:00:00Z",
      issueBody: quote,
      commits: [FEE_COMMIT],
      parentFiles: { [PARENT_COMMIT]: { [file]: parent } },
    }, { notes: [{ ...feeNote(), requirementQuote: quote }] });
    assertEquals(r.retry, undefined);
    if (reported === undefined) {
      assertEquals(r.findings, []);
      assertEquals(r.approved.length, 1);
      return;
    }
    assertEquals(r.findings.length, 1);
    const { problem } = r.findings[0]!;
    assert(
      problem.endsWith(`replacing a newer contract — \`${reported[0]}\``),
      problem,
    );
    assert(problem.includes(`issue states (\`${reported[1]}\`)`), problem);
    assertEquals(r.approved, []);
  });
}

const NEWER_COMMIT = "d00d" + "3".repeat(36);

// Two base commits since the issue, the older one first: `before` precedes it,
// `between` is what it left, and `base` is what the newer one left.
async function assessTwoCommits(
  texts: { before: string; between: string; base: string; head: string },
  olderMessage = "",
): Promise<TestChangeAssessment> {
  const file = "tests/fee_test.ts";
  const quote = "The fee is 5";
  return await assess({
    base: { [file]: texts.base },
    head: { [file]: texts.head },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    issueBody: quote,
    commits: [
      { ...FEE_COMMIT, message: olderMessage },
      {
        ...FEE_COMMIT,
        sha: NEWER_COMMIT,
        date: "2026-07-01T00:00:00Z",
        parent: BASE_COMMIT,
      },
    ],
    parentFiles: {
      [PARENT_COMMIT]: { [file]: texts.before },
      [BASE_COMMIT]: { [file]: texts.between },
    },
  }, { notes: [{ ...feeNote(), requirementQuote: quote }] });
}

const terms = (fee: number, total: number, assertion = "assertEquals") =>
  `${assertion}(terms(), { fee: ${fee}, total: ${total} });`;
const charged = (assertion: string) => feeTests(["fee is charged", assertion]);

const TWO_COMMIT_HISTORIES: {
  history: string;
  before: string;
  between: string;
  base: string;
  head: string;
  olderMessage?: string;
  // The base statement the older commit is reported for.
  reported?: string;
}[] = [
  {
    history: "the older commit changed the stated value, the newer one did not",
    before: charged(terms(3, 100)),
    between: charged(terms(7, 100)),
    base: charged(terms(7, 118)),
    head: charged(terms(5, 121)),
    reported: terms(7, 118),
  },
  {
    history: "neither commit changed the stated value",
    before: charged(terms(7, 90)),
    between: charged(terms(7, 100)),
    base: charged(terms(7, 118)),
    head: charged(terms(5, 121)),
  },
  {
    history: "the newer commit only reworded the assertion",
    before: charged(terms(3, 100)),
    between: charged(terms(7, 100)),
    base: charged(terms(7, 100, "assertStrictEquals")),
    head: charged(terms(5, 100, "assertStrictEquals")),
    reported: terms(7, 100, "assertStrictEquals"),
  },
  {
    history: "a same-issue commit set the value the newer one kept",
    before: charged(terms(3, 100)),
    between: charged(terms(7, 100)),
    base: charged(terms(7, 118)),
    head: charged(terms(5, 121)),
    olderMessage: "Fee part one (#77)",
  },
  {
    history: "another test holds a different value in the same shape",
    before: feeTests(
      ["fee is charged", terms(7, 90)],
      ["express fee is charged", terms(9, 40)],
    ),
    between: feeTests(
      ["fee is charged", terms(7, 100)],
      ["express fee is charged", terms(9, 50)],
    ),
    base: feeTests(
      ["fee is charged", terms(7, 118)],
      ["express fee is charged", terms(9, 60)],
    ),
    head: feeTests(
      ["fee is charged", terms(5, 121)],
      ["express fee is charged", terms(9, 60)],
    ),
  },
  {
    history: "the older commit moved the assertion as it changed the value",
    before: feeTests(
      ["fee is charged", terms(3, 100)],
      ["express fee is charged", "assert(express);"],
    ),
    between: feeTests(
      ["fee is charged", "assert(charged);"],
      ["express fee is charged", "assert(express);"],
      ["the standard fee is charged", terms(7, 100)],
    ),
    base: feeTests(
      ["fee is charged", "assert(charged);"],
      ["express fee is charged", "assert(express);"],
      ["the standard fee is charged", terms(7, 118)],
    ),
    head: feeTests(
      ["fee is charged", "assert(charged);"],
      ["express fee is charged", "assert(express);"],
      ["the standard fee is charged", terms(5, 121)],
    ),
    reported: terms(7, 118),
  },
  {
    history: "the older commit added an assertion above the one it changed",
    before: charged(terms(3, 100)),
    between: charged(`${terms(9, 40)}\n  ${terms(7, 100)}`),
    base: charged(`${terms(9, 40)}\n  ${terms(7, 118)}`),
    head: charged(`${terms(9, 40)}\n  ${terms(5, 121)}`),
    reported: terms(7, 118),
  },
  {
    history: "both commits re-measured two same-shape assertions of one test",
    before: charged(`${terms(9, 30)}\n  ${terms(7, 90)}`),
    between: charged(`${terms(9, 40)}\n  ${terms(7, 100)}`),
    base: charged(`${terms(9, 50)}\n  ${terms(7, 118)}`),
    head: charged(`${terms(9, 50)}\n  ${terms(5, 121)}`),
  },
  {
    history: "the newer commit changed only another assertion of the test",
    before: charged(`${terms(7, 40)}\n  ${terms(3, 90)}`),
    between: charged(`${terms(7, 40)}\n  ${terms(7, 100)}`),
    base: charged(`${terms(7, 50)}\n  ${terms(7, 100)}`),
    head: charged(`${terms(7, 50)}\n  ${terms(5, 100)}`),
    reported: terms(7, 100),
  },
  {
    history: "the older commit changed one of two tests sharing the assertion",
    before: feeTests(
      ["fee is charged", terms(3, 100)],
      ["fee is shown", terms(3, 100)],
    ),
    between: feeTests(
      ["fee is charged", terms(7, 100)],
      ["fee is shown", terms(3, 100)],
    ),
    base: feeTests(
      ["fee is charged", terms(7, 118)],
      ["fee is shown", terms(3, 100)],
    ),
    head: feeTests(
      ["fee is charged", terms(5, 121)],
      ["fee is shown", terms(3, 100)],
    ),
    reported: terms(7, 118),
  },
];

for (
  const { history, olderMessage, reported, ...texts } of TWO_COMMIT_HISTORIES
) {
  Deno.test(`a stated value is traced past a base commit that left it alone: ${history} (Issue #5786)`, async () => {
    const r = await assessTwoCommits(texts, olderMessage);
    assertEquals(r.retry, undefined);
    if (reported === undefined) {
      assertEquals(r.findings, []);
      assertEquals(r.approved.length, 1);
      return;
    }
    assertEquals(r.findings.length, 1);
    const { problem } = r.findings[0]!;
    assert(problem.includes("introduced by c0ffee1"), problem);
    assert(
      problem.endsWith(`replacing a newer contract — \`${reported}\``),
      problem,
    );
    assertEquals(r.approved, []);
  });
}

const valueFile = (literal: string) =>
  `Deno.test("fee is charged", () => {
  assertEquals(value, ${literal});
});
`;

Deno.test("a stated value is matched as a number, a string or a boolean (Issue #5786)", async () => {
  const rows: [string, string, string, string, boolean][] = [
    ["The fee is 5", "3", "7", "5", true],
    ["The cap is $1,000 per order", "300", "700", "1_000", true],
    ["The default mode is strict", '"off"', '"lenient"', '"strict"', true],
    ["The switch is true by default", "true", "false", "true", true],
    ["See #5 for the fee", "3", "7", "5", false],
    ["The fee is 50", "3", "7", "5", false],
    [
      "The default mode is strictly checked",
      '"off"',
      '"lenient"',
      '"strict"',
      false,
    ],
  ];
  for (const [quote, parent, base, head, blocked] of rows) {
    const message = `quote: ${quote}`;
    const r = await assess({
      base: { "tests/fee_test.ts": valueFile(base) },
      head: { "tests/fee_test.ts": valueFile(head) },
      issueCreatedAt: "2026-01-01T00:00:00Z",
      issueBody: quote,
      commits: [FEE_COMMIT],
      parentFiles: {
        [PARENT_COMMIT]: { "tests/fee_test.ts": valueFile(parent) },
      },
    }, { notes: [{ ...feeNote(), requirementQuote: quote }] });
    assertEquals(r.retry, undefined, message);
    if (blocked) {
      assertEquals(r.findings.length, 1, message);
      assert(
        r.findings[0]!.problem.includes("issue text alone does not authorise"),
        message,
      );
      assertEquals(r.approved, [], message);
    } else {
      assertEquals(r.findings, [], message);
      assertEquals(r.approved.length, 1, message);
    }
  }
});

Deno.test("a re-measured figure needs no history walk, a stated value over a long history still fails closed (Issue #5786)", async () => {
  const hundred = (file: string): Commit[] =>
    Array.from({ length: 100 }, (_, i) => ({
      ...FEE_COMMIT,
      file,
      sha: `${i.toString(16).padStart(2, "0")}${"1".repeat(38)}`,
      date: `2026-06-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
    }));
  const computed = await assess({
    base: { [ORDERS]: ORDERS_BASE },
    head: { [ORDERS]: ORDERS_HEAD },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    issueBody: `Acceptance: ${RULE}.`,
    commits: hundred(ORDERS),
  }, { pr: ORDERS_PR, notes: [orderNote(2, "totals the orders")] });
  assertEquals(computed.findings, []);
  assertEquals(computed.approved.length, 1);
  const stated = await assess({
    base: { "tests/fee_test.ts": BASE_FEE },
    head: { "tests/fee_test.ts": HEAD_FEE },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    commits: hundred("tests/fee_test.ts"),
  }, { notes: [feeNote()] });
  assert(
    stated.findings.some((f) =>
      f.problem.includes(
        "too many base changes since the issue to check",
      ) && f.fix?.startsWith("Restore the newer expectation")
    ),
  );
  assertEquals(stated.approved, []);
});

Deno.test("hostile input: long literals, quotes and digit runs in a statement still give the result (Issue #5786)", async () => {
  const LONG_ARG = `"${'\\"'.repeat(20_000)}${" ".repeat(100_000)}${
    "1".repeat(100_000)
  }"`;
  const longFee = (v: number) =>
    `Deno.test("fee is charged", () => {
  assertEquals(fee, ${v}, ${LONG_ARG});
});
`;
  const quote = `The fee is 5 ${"1,".repeat(50_000)}x`;
  const r = await assess({
    base: { "tests/fee_test.ts": longFee(7) },
    head: { "tests/fee_test.ts": longFee(5) },
    issueCreatedAt: "2026-01-01T00:00:00Z",
    issueBody: quote,
    commits: [FEE_COMMIT],
    parentFiles: { [PARENT_COMMIT]: { "tests/fee_test.ts": longFee(3) } },
  }, { notes: [{ ...feeNote(), requirementQuote: quote }] });
  assertEquals(r.retry, undefined);
  assertEquals(r.findings.length, 1);
  assertFinding(
    r,
    "issue text alone does not authorise replacing a newer contract",
  );
  assertEquals(r.approved, []);
});

Deno.test("skip markers: a newly ignored or skipped test is a removal, whatever the review", async () => {
  const cases: [string, string][] = [
    [
      'Deno.test({\n  name: "fee",\n  fn() {\n    assertEquals(fee, 5);\n  },\n});\n',
      'Deno.test({\n  name: "fee",\n  ignore: true,\n  fn() {\n    assertEquals(fee, 5);\n  },\n});\n',
    ],
    [
      'it("fee", () => {\n  expect(fee).toBe(5);\n});\n',
      'it.skip("fee", () => {\n  expect(fee).toBe(5);\n});\n',
    ],
    [
      'it("fee", () => {\n  expect(fee).toBe(5);\n});\n',
      'it.only("fee", () => {\n  expect(fee).toBe(5);\n});\n',
    ],
    [
      "#[test]\nfn fee() {\n    assert_eq!(fee(), 5);\n}\n",
      "#[test]\n#[ignore]\nfn fee() {\n    assert_eq!(fee(), 5);\n}\n",
    ],
    [
      "def test_fee():\n    assert fee() == 5\n",
      "@pytest.mark.skip\ndef test_fee():\n    assert fee() == 5\n",
    ],
    [
      "func TestFee(t *testing.T) {\n\tassertFee(t)\n}\n",
      'func TestFee(t *testing.T) {\n\tt.Skip("later")\n\tassertFee(t)\n}\n',
    ],
  ];
  for (const [base, head] of cases) {
    assert(compareFile(base, head).removed.length > 0, head);
    const r = await assess({
      base: { "tests/fee_test.ts": base },
      head: { "tests/fee_test.ts": head },
    }, { testChanges: "trivial" });
    assertFinding(r, "test protection removed with no review note");
  }
  // An ignore: false is not a skip; an existing skip kept is not a new one.
  assertEquals(
    skipMarkers("Deno.test({ name: 'x', ignore: false, fn() {} });"),
    [],
  );
  const kept = "#[test]\n#[ignore]\nfn a() {}\n";
  assertEquals(compareFile(kept, kept).removed, []);
});

Deno.test("adjacent block comment removes protection in a TypeScript test", async () => {
  const base = BASE_FEE;
  const head = base.replace(
    "  assertEquals(fee, 7);",
    "  void 0/*\n  assertEquals(fee, 7);\n  */;",
  );
  assertEquals(compareFile(base, head).removed, ["assertEquals(fee, 7);"]);
  const r = await assess({
    base: { "tests/fee_test.ts": base },
    head: { "tests/fee_test.ts": head },
  });
  assertFinding(r, "test protection removed with no review note");
});

Deno.test("shell and PowerShell globs do not hide removed tests", async () => {
  const cases = [
    {
      path: "tests/fee.bats",
      prefixes: [
        'for f in "$dir"/*.sh; do :; done',
        "for f in ${dir}/*.sh; do :; done",
        "ls /*",
        "ls */*.sh",
      ],
      kept: '@test "kept" {\n  run true\n}\n',
      removed: '@test "removed" {\n  run false\n}\n',
    },
    {
      path: "tests/Fee.Tests.ps1",
      prefixes: ["$fixtures = Get-ChildItem fixtures/*.json"],
      kept: "It 'kept' {\n  1 | Should -Be 1\n}\n",
      removed: "It 'removed' {\n  2 | Should -Be 2\n}\n",
    },
  ];
  for (const { path, prefixes, kept, removed } of cases) {
    for (const prefix of prefixes) {
      const head = prefix + "\n" + kept;
      const base = head + removed;
      const pr = { testChanges: { removed: [], edited: [path] } };
      const r = await assess({
        base: { [path]: base },
        head: { [path]: head },
      }, { pr });
      assertFinding(r, "test protection removed with no review note");
      const unchanged = await assess({
        base: { [path]: base },
        head: { [path]: base },
      }, { pr });
      assertEquals(unchanged.findings, []);
    }
  }
});

Deno.test("wrapped Deno ignore values preserve false controls and catch skipped tests", async () => {
  const base =
    'Deno.test({\n  name: "fee",\n  fn() {\n    assertEquals(fee, 5);\n  },\n});\n';
  for (const value of ["true", "shouldSkip"]) {
    const head = base.replace(
      "  fn()",
      `  ignore:\n    // reason\n    ${value},\n  fn()`,
    );
    assert(compareFile(base, head).removed.length > 0);
    const r = await assess({
      base: { "tests/fee_test.ts": base },
      head: { "tests/fee_test.ts": head },
    });
    assertFinding(r, "test protection removed with no review note");
  }
  const enabled = base.replace("  fn()", "  ignore:\n    false,\n  fn()");
  assertEquals(compareFile(base, enabled).removed, []);
  const r = await assess({
    base: { "tests/fee_test.ts": base },
    head: { "tests/fee_test.ts": enabled },
  });
  assertEquals(r.findings, []);
});

Deno.test("known limits, pinned: dead-code wrapping and an early return are not detected", () => {
  const base = 'Deno.test("fee", () => {\n  assertEquals(fee, 5);\n});\n';
  const deadCode =
    'Deno.test("fee", () => {\n  if (false) {\n    assertEquals(fee, 5);\n  }\n});\n';
  const earlyReturn =
    'Deno.test("fee", () => {\n  return;\n  assertEquals(fee, 5);\n});\n';
  // Both pass the scan; the model's review is what catches them (documented
  // in CODING-STANDARDS.md and the PR summary).
  assertEquals(compareFile(base, deadCode).removed, []);
  assertEquals(compareFile(base, earlyReturn).removed, []);
});

Deno.test("known limit, pinned: a removal offset by an added statement of the same kind in that file is a change, left to the review", () => {
  const base = 'Deno.test("a", () => {\n  assertEquals(a, 1);\n});\n';
  const head = 'Deno.test("a", () => {\n  assertEquals(b, 2);\n});\n';
  const loss = compareFile(base, head);
  assertEquals(loss.lost, ["assertEquals(a, 1);"]);
  assertEquals(loss.removed, []);
});

Deno.test("PowerShell block comments cannot hide removed Pester protection", async () => {
  const path = "tests/Fee.Tests.ps1";
  const kept = "It 'kept' {\n  1 | Should -Be 1\n";
  const assertion = "  2 | Should -Be 2\n";
  const second = "It 'removed' {\n  3 | Should -Be 3\n}\n";
  const base = kept + assertion + "}\n" + second;
  const quoted = "$literal = '<#'\n";
  const cases: [string, string][] = [
    [base, kept + "  <#\n" + assertion + "  #>\n}\n" + second],
    [base, kept + assertion + "}\n<#\n" + second + "#>\n"],
    [quoted + base, quoted + kept + assertion + "}\n"],
  ];
  const pr = { testChanges: { removed: [], edited: [path] } };
  for (const [before, after] of cases) {
    const result = await assess({
      base: { [path]: before },
      head: { [path]: after },
    }, { pr, testChanges: "trivial" });
    assertFinding(result, "test protection removed with no review note");
  }
  const unchanged = await assess({
    base: { [path]: quoted + base },
    head: { [path]: quoted + base },
  }, { pr, testChanges: "trivial" });
  assertEquals(unchanged.findings, []);
});

Deno.test("adding a platform-conditional Deno test does not remove existing protection", async () => {
  const added =
    'Deno.test({\n  name: "platform only",\n  ignore: Deno.build.os === "windows",\n  fn() {\n    assertEquals(platform(), true);\n  },\n});\n';
  const path = "tests/fee_test.ts";
  const r = await assess({
    base: { [path]: ONE_TEST },
    head: { [path]: ONE_TEST + added },
  });
  assertEquals(r.findings, []);
});

Deno.test("moving a conditional Deno test preserves protection", async () => {
  const a = "tests/a_test.ts";
  const b = "tests/b_test.ts";
  const conditional =
    'Deno.test({\n  name: "platform only",\n  ignore: Deno.build.os === "windows",\n  fn() {\n    assertEquals(platform(), true);\n  },\n});\n';
  const r = await assess({
    base: { [a]: ONE_TEST + conditional, [b]: ONE_TEST },
    head: { [a]: ONE_TEST, [b]: ONE_TEST + conditional },
  }, { pr: { testChanges: { removed: [], edited: [a, b] } } });
  assertEquals(r.findings, []);
});

Deno.test("ordinary skip and nested ignore arguments are not test skip options", async () => {
  const path = "tests/fee_test.ts";
  const base =
    'Deno.test({\n  name: "fee",\n  fn() {\n    assertEquals(fee(), 5);\n  },\n});\n';
  const head = base.replace(
    "    assertEquals",
    "    configure({\n      skip: 10,\n      ignore: [dir],\n    });\n    assertEquals",
  );
  const r = await assess({ base: { [path]: base }, head: { [path]: head } });
  assertEquals(r.findings, []);
});

Deno.test("adding a conditional test cannot mask disabling an existing named Deno test", async () => {
  const path = "tests/fee_test.ts";
  const base =
    'Deno.test({\n  name: "fee",\n  fn() {\n    assertEquals(fee(), 5);\n  },\n});\n';
  const added =
    'Deno.test({\n  name: "platform",\n  ignore: Deno.build.os === "windows",\n  fn() {\n    assertEquals(platform(), true);\n  },\n});\n';
  const head = base.replace("  fn()", "  ignore: true,\n  fn()") + added;
  const r = await assess({ base: { [path]: base }, head: { [path]: head } });
  assertFinding(r, "test protection removed with no review note");
  assertFinding(r, "ignore: true");
});

Deno.test("changing an existing conditional ignore is not proof of lost protection", async () => {
  const path = "tests/fee_test.ts";
  const base =
    'Deno.test({\n  name: "fee",\n  ignore: Deno.build.os === "windows",\n  fn() {\n    assertEquals(fee(), 5);\n  },\n});\n';
  const reworded = base.replace('=== "windows"', "=== 'windows'");
  const wider = base.replace(
    '=== "windows"',
    '=== "windows" || Deno.build.os === "darwin"',
  );
  for (const [before, after] of [[base, reworded], [wider, base]] as const) {
    const r = await assess({
      base: { [path]: before },
      head: { [path]: after },
    });
    assertEquals(r.findings, []);
  }
  const disabled = base.replace('Deno.build.os === "windows"', "true");
  const r = await assess({
    base: { [path]: base },
    head: { [path]: disabled },
  });
  assertFinding(r, "test protection removed with no review note");
});

Deno.test("equivalent parenthesised boolean ignores preserve the existing skip state", async () => {
  const path = "tests/fee_test.ts";
  const base =
    'Deno.test({\n  name: "fee",\n  ignore: (true),\n  fn() {\n    assertEquals(fee(), 5);\n  },\n});\n';
  const literal = base.replace("(true)", "true");
  for (const [before, after] of [[base, literal], [literal, base]] as const) {
    const r = await assess({
      base: { [path]: before },
      head: { [path]: after },
    });
    assertEquals(r.findings, []);
  }
  const enabled = base.replace("(true)", "((false))");
  const r = await assess({
    base: { [path]: enabled },
    head: { [path]: literal },
  });
  assertFinding(r, "test protection removed with no review note");
});

Deno.test("same Deno test name in two modules does not share skip state", async () => {
  const a = "tests/a_test.ts";
  const b = "tests/b_test.ts";
  const running =
    'Deno.test({\n  name: "fee",\n  fn() {\n    assertEquals(fee(), 5);\n  },\n});\n';
  const ignored = running.replace("  fn()", "  ignore: shouldSkip,\n  fn()");
  const pr = { testChanges: { removed: [], edited: [a, b] } };
  const added = await assess({
    base: { [a]: ONE_TEST, [b]: running },
    head: { [a]: ONE_TEST + ignored, [b]: running + "\n// edited\n" },
  }, { pr });
  assertEquals(added.findings, []);
  const disabled = await assess({
    base: { [a]: running, [b]: ignored },
    head: { [a]: ignored, [b]: ignored + "\n// edited\n" },
  }, { pr });
  assertFinding(disabled, "test protection removed with no review note");
});
