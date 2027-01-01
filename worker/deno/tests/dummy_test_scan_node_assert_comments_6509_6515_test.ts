/**
 * Issues #6509 and #6515: the dummy-test scan reads a `Deno.test` options
 * object's `fn` past a comment before it (#6509), and counts Node's
 * `assert.<method>(...)` calls as assertions with the strength of their plain
 * forms (#6515). Each case runs through `scanDummyTests` on a new file and on
 * an edited one; edited-file callbacks are not `async`, since an `async (` is
 * an out-of-view call there.
 */

import { assertEquals } from "@std/assert";
import { added } from "./support/new_file_diff.ts";
import { type DummyTestScan, scanDummyTests } from "../lib/dummy_test_scan.ts";

const FILE = "tests/node_test.ts";

/** The same lines as an edit of an existing file (hunk not at line 1). */
function edited(file: string, text: string): string {
  const lines = text.replace(/\n$/, "").split("\n");
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -40,0 +41,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join("\n") + "\n";
}

/** Scan the text as a new file and as an edited one. */
function both(text: string): Array<[string, DummyTestScan]> {
  return [
    ["new", scanDummyTests(added(FILE, text))],
    ["edited", scanDummyTests(edited(FILE, text))],
  ];
}

/** New-side line of a line counted from 1 in the text, for each form. */
function at(form: string, line: number): number {
  return form === "new" ? line : 40 + line;
}

/** Each finding as `[rule, line]`. */
function rules(scan: DummyTestScan): Array<[string, number]> {
  return scan.findings.map((f) => [f.rule, f.line]);
}

// --- #6509: a comment before the fn property ---

const COMMENTED: Array<[string, string]> = [
  [
    "a line comment",
    `  name: "a",\n  // shared with the other suite\n  fn: check,`,
  ],
  [
    "a trailing comment on the entry before",
    `  name: "a", // short\n  fn: check,`,
  ],
  ["a block comment", `  name: "a",\n  /* shared */ fn: check,`],
  ["a shorthand fn under a comment", `  name: "a",\n  // shared\n  fn,`],
];

for (const [label, entries] of COMMENTED) {
  const name = entries.includes("fn: check") ? "check" : "fn";
  Deno.test(`a named callback under ${label} is judged by the function it names (Issue #6509)`, () => {
    for (
      const [body, expected] of [
        ["assertEquals(run(), 1);", []],
        ["console.log(1);", [["no-assertion", 2]]],
      ] as Array<[string, Array<[string, number]>]>
    ) {
      for (
        const [form, scan] of both(`function ${name}() { ${body} }
Deno.test({
${entries}
});
`)
      ) {
        assertEquals(
          rules(scan),
          expected.map(([r, l]) => [r, at(form, l)]),
          `${form}: ${body}`,
        );
        if (form === "new") assertEquals(scan.notes, [], body);
      }
    }
  });
}

Deno.test("a callback passed last under a comment is judged by the function it names (Issue #6509)", () => {
  for (
    const [form, scan] of both(`function check() { console.log(1); }
Deno.test("a", // shared
  check);
`)
  ) {
    assertEquals(rules(scan), [["no-assertion", at(form, 2)]], form);
  }
});

// --- #6515: Node's assert methods ---

const NODE_STRONG = [
  "assert.equal(add(1, 1), 2);",
  "assert.strictEqual(add(1, 1), 2);",
  "assert.deepEqual(list(), [1]);",
  "assert.deepStrictEqual(list(), [1]);",
  "assert.match(text(), /ok/);",
  "assert.throws(() => parse(bad));",
  "assert.ok(add(1, 1) === 2);",
  "assert.notEqual(add(1, 1), 3);",
  "assert.strict.equal(add(1, 1), 2);",
  "t.assert.equal(add(1, 1), 2);",
];

for (const line of NODE_STRONG) {
  Deno.test(`a test asserting only with ${line.slice(0, line.indexOf("("))} is accepted (Issue #6515)`, () => {
    for (
      const [form, scan] of both(`test("adds", (t) => {
  ${line}
});
`)
    ) {
      assertEquals(scan.findings, [], form);
      assertEquals(scan.notes, [], form);
    }
  });
}

const NODE_WEAK = [
  "assert.ok(value);",
  "assert.strict(value);",
  "assert.doesNotThrow(() => parse(good));",
  "assert.notEqual(result(), undefined);",
  "assert.notStrictEqual(result(), null);",
];

for (const line of NODE_WEAK) {
  Deno.test(`a test whose only assertion is ${line} is success-only (Issue #6515)`, () => {
    for (
      const [form, scan] of both(`test("reads", () => {
  ${line}
});
`)
    ) {
      assertEquals(rules(scan), [["success-only", at(form, 1)]], form);
    }
  });
}

Deno.test("a test calling an in-view helper that asserts with assert.equal is accepted (Issue #6515)", () => {
  for (
    const [form, scan] of both(`function expectSum(a: number, b: number) {
  assert.equal(add(a, b), a + b);
}
function sums(a: number) {
  assert.equal(add(a, 0), a);
}
test("adds", () => {
  sums(2);
});
`)
  ) {
    assertEquals(scan.findings, [], form);
    assertEquals(scan.notes, [], form);
  }
});

Deno.test("a test with no assertion beside node:assert is still refused (Issue #6515)", () => {
  for (
    const [form, scan] of both(`test("adds", () => {
  assert.equal(add(1, 1), 2);
});
test("logs", () => {
  console.log(1);
});
`)
  ) {
    assertEquals(rules(scan), [["no-assertion", at(form, 4)]], form);
  }
});

Deno.test("a method of another object named like an assertion is not counted (Issue #6515)", () => {
  for (
    const [form, scan] of both(`test("logs", () => {
  logger.equal(1, 2);
  asserter.equal(1, 2);
});
`)
  ) {
    assertEquals(rules(scan), [["no-assertion", at(form, 1)]], form);
  }
});

Deno.test("an assert reached through a longer property path is counted (Issue #6515)", () => {
  for (
    const [form, scan] of both(`test("adds", (ctx) => {
  ctx.t.assert.deepEqual([1], [1]);
});
`)
  ) {
    assertEquals(scan.findings, [], form);
    assertEquals(scan.notes, [], form);
  }
});
